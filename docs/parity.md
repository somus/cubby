# What each route can do, and what shared mailboxes lack

This document compares the routes into Cubby: JMAP, IMAP with SMTP submission as its sending half, the `cubby` CLI,
the MCP server (`cubby mcp`, [ADR 0055](adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md)) and, for
calendars and contacts, CalDAV and CardDAV. It serves two project goals: every core function can be reached and
performed over any route, and shared mailboxes are first class. It describes the code as it was read on 2026-12-03,
not what is planned. The gaps it finds are the roadmap; nothing here is a decision.

Part 1 is the matrix. Part 2 describes shared mailboxes as they work today and what keeps them from being first class.
Part 3 lists the gaps, most blocking first. Update a cell in the same commit as a change to the behaviour it describes,
as for the conformance documents.

## How to read the matrix

Each cell is one of:

| Value | Meaning |
|---|---|
| yes | The route performs the function for an ordinary User with the rights for it. |
| yes (J) | MCP only: no typed tool does it, but the generic `jmap_request` tool sends the JMAP methods that do, within its 40,000-byte result (200,000 when asked) ([ADR 0055](adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md)). |
| partial (n) | The route does part of it; note n says what is missing. |
| no | The route's protocol could carry it, and Cubby does not. |
| n/a | The route's protocol cannot express it; a note says why where it is not obvious. |
| unknown | The code read did not settle it; the note says what was read. |

The CLI column counts what a User reaches with an app password. Most CLI commands call the admin API, which answers an
Operator, and for Grants, Addresses, Share links and some Account settings an admin of that Account (`authorize` in
`packages/worker/src/admin/service.ts`); a note says when a command needs the Operator. IMAP and SMTP carry no
contacts or calendars, so those tables leave that column out. The DAV column appears only where CalDAV or CardDAV could
carry the function. Evidence names a file and symbol, or a conformance item (`jmap` M10 is
[jmap-conformance.md](jmap-conformance.md) item M10; `imap`, `smtp`, `caldav` and `carddav` likewise).

### A restricted app password

The matrix is for an unrestricted app password. One created with `--allow`
([ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)) keeps of each cell only what its
Permissions open, on every route alike: what a Permission opens on one route it opens on the others, and the server
refuses the rest. `read` is always among them, except in a send-only password, `mail:send` alone: it reaches SMTP
submission, over SMTP or as a raw message to `POST /submit` (`smtp` H1), and nothing else, and every other route,
`cubby mcp` included, refuses it at login. This table is not
counted in the Totals.

| Permission | JMAP | IMAP/SMTP | MCP tools it opens | DAV |
|---|---|---|---|---|
| `read` | every read, and its own PushSubscriptions | LIST, SELECT, FETCH, SEARCH, STATUS, MYRIGHTS | `list_mailboxes`, `search_emails`, `read_email`, `download_blob`, `list_grants`, `list_calendars`, `search_events`, `read_event`, `list_address_books`, `search_contacts`, `read_contact` | every read |
| `mail:organise` | `Email/set` update (moves, Trash included, and keywords), `isSubscribed`, notification dismissal | STORE, COPY and MOVE within an Account, SUBSCRIBE | `update_emails` | none |
| `mail:compose` | `Email/set` create, `Email/import`, `Email/copy`, uploads | APPEND, COPY or MOVE into another Account | `upload_blob` | none |
| `mail:destroy` | `Email/set` destroy, `onSuccessDestroyEmail`, a Submission's destroy, `onDestroyRemoveEmails` | EXPUNGE, MOVE out of an Account, DELETE of a Mailbox holding Emails | none (`jmap_request`) | none |
| `mail:send` | `EmailSubmission/set`, `MDN/send`, `sendSchedulingMessages` | SMTP MAIL, `POST /submit` | `send_email`, with `mail:compose` and `mail:organise` | a CalDAV write that schedules |
| `contacts:write` | Contacts' writes, uploads | n/a | `create_contact`, `update_contact`, `delete_contact`, `upload_blob` | CardDAV writes |
| `calendars:write` | Calendars' writes, uploads | n/a | `create_event`, `update_event`, `delete_event`, `upload_blob` | CalDAV writes |
| `manage` | Mailbox create, rename, destroy and `shareWith`, a collection's `shareWith`, Identities, Share links, `Import/set`, `Principal/set`, `Grant/set`, Sieve and vacation (with `mail:send`) | CREATE, RENAME, DELETE, GETACL, LISTRIGHTS, SETACL | `set_grant` | none |

`cubby mcp` offers only the tools a password's Permissions cover ([mcp.md](mcp.md#what-each-tool-needs)); `session`
and `jmap_request` always. The CLI's admin commands refuse a restricted password, as any scoped one; its JMAP
commands (`account export`, the imports, `identity`) get what JMAP gives it.

# Part 1. The capability matrix

## Reading mail

| Function | JMAP | IMAP/SMTP | CLI | MCP | Evidence |
|---|---|---|---|---|---|
| List Mailboxes, with roles and counts | yes | yes | no | yes | `Mailbox/get` (`packages/jmap/src/methods.ts`); IMAP LIST, LSUB, STATUS (`#handlers` in `packages/worker/src/imap/session.ts`); MCP `list_mailboxes`; no mailbox command in `packages/cli/src/commands.ts` (`account export --mailbox` takes paths) |
| Query, filter and sort Emails | yes | yes | no | yes | `Email/query`; IMAP SEARCH, SORT, ESEARCH (`CAPABILITIES`); MCP `search_emails` (any FilterCondition) |
| Full-text search | yes | yes | no | yes | `jmap` Q6; `imap` S1, S2, S6; `search_emails` passes the filter through |
| Fetch a message (headers, body, raw) | yes | yes | partial (1) | partial (2) | `Email/get`, download route; IMAP FETCH, BINARY; `account export`; MCP `read_email`, `download_blob` |
| Threads | yes | yes | no | yes (J) | `Thread/get`; IMAP THREAD=REFERENCES (`imap` T4); MCP `search_emails` has `collapseThreads` and `threadId`, Thread/get raw |
| Search snippets and previews | yes | yes (3) | no | yes | `SearchSnippet/get`; IMAP FETCH PREVIEW (RFC 8970, `imap` F9); `search_emails` returns `preview` |
| Sync changes since a known state | yes | yes | no | yes (J) | `/changes`, `/queryChanges`; IMAP CONDSTORE, QRESYNC |

1. `cubby account export` writes whole Mailboxes as mbox or Maildir; it cannot fetch one message or search.
2. `read_email` cuts the body at `maxBodyBytes` (at most 100,000) and lists at most 50 attachments; the raw message
   through `download_blob` is cut at 200,000 bytes of text.
3. IMAP's PREVIEW is the Email's stored preview; IMAP has no search snippet, a preview with the matches marked.

## Changing mail

| Function | JMAP | IMAP/SMTP | CLI | MCP | Evidence |
|---|---|---|---|---|---|
| Set and clear Keywords (`$seen`, `$flagged`, custom) | yes | yes | no | yes | `Email/set`; IMAP STORE; MCP `update_emails` |
| Mark spam or not spam, training the Account's filter | yes | partial (4) | no | yes | [ADR 0019](adr/0019-bayes-trains-from-user-labels-in-a-job.md); [ADR 0020](adr/0020-imap-object-ids-threadid-and-tombstone-retention.md) ("only `jmap` trains") |
| Move and copy within an Account | yes | yes | no | yes | `Email/set` `mailboxIds`; IMAP COPY, MOVE (`imap` W1 to W3); `update_emails` |
| Copy and move between Accounts | yes | yes | no | yes (J) | `Email/copy`; `imap` W8 (`#copyAcross`, `#moveOut`) |
| Delete and expunge | yes | yes | no | yes (J) | `Email/set` destroy (`jmap` E11); IMAP STORE `\Deleted`, EXPUNGE (`imap` W5) |
| Create, rename, move and delete Mailboxes | yes | yes | no | yes (J) | `Mailbox/set` (`jmap` M3, M4); IMAP CREATE, RENAME, DELETE (`imap` N3 to N5) |
| Subscribe and unsubscribe | yes | yes | no | yes (J) | `isSubscribed` (`jmap` M8); IMAP SUBSCRIBE (`imap` N6) |

4. IMAP STORE and MOVE set `$Junk` and file into Junk, but an `imap` label trains nothing, so a client's own
   classifier does not feed the model. This is by design, kept by the owner on 2026-12-11: IMAP clients set `$Junk`
   and file into Junk from their own classifiers, the self-training ADR 0019 rules out, and IMAP cannot tell a
   person's label from one of those (ADR 0020).

## Sending

| Function | JMAP | IMAP/SMTP | CLI | MCP | Evidence |
|---|---|---|---|---|---|
| Compose and submit | yes | yes | no (5) | yes (6) | `EmailSubmission/set`; SMTP submission (`smtp` E1), also a raw message over HTTP (`smtp` H1); MCP `send_email` |
| A Sent copy filed in the sending Account | yes | partial (7) | no | yes | `onSuccessUpdateEmail` (`jmap` S8); `smtp` E5; `send_email` moves the draft to Sent |
| Held or scheduled send | yes | no (8) | no | yes (J) | `jmap` S3 (HOLDFOR, HOLDUNTIL); `smtp` "Extensions advertised" (no FUTURERELEASE); `send_email` takes no send time |
| Undo a send within the undo window | yes | no (9) | no | yes (J) | `jmap` S2, S8; `undoWindowSeconds: 0` in `packages/worker/src/account/smtp.ts` |
| Delivery status and bounces | yes | yes | no | yes (J) | `deliveryStatus` (`jmap` S9); DSNs filed in the Inbox (`smtp` R1 to R6) |
| Large files sent as Share links | yes | no | partial (10) | partial (11) | `urn:cubby:ext:linkLargeAttachments` and Share (`jmap` X); SMTP `SIZE 5225472`, no rewrite |
| Drafts: save, edit, resume | yes | yes | no | yes (J) | `Email/set` with `$draft`; IMAP APPEND to Drafts; `send_email` makes a draft only to submit it |
| List Identities | yes | n/a | yes | yes (J) | `Identity/get`; `cubby identity list` (JMAP as the credential) |
| Create, update and delete Identities | yes | n/a | partial (12) | yes (J) | `Identity/set`, admin only (`jmap` S7); `cubby identity create` |
| Send an MDN (read receipt) | yes | yes (13) | no | yes (J) | `MDN/send`, `MDN/parse` (`jmap` MDN1 to MDN5); `smtp` E6 |

5. `cubby account canary-headers` sends one fixed test message between the deployment's own Domains; there is no send
   command.
6. `send_email` sends plain text with attachments by blobId; HTML or a hand-built MIME message needs `jmap_request`.
7. For a Shared Account the server files the copy in its Sent at acceptance (`smtp` E5,
   [ADR 0068](adr/0068-a-send-as-a-shared-accounts-identity-files-a-sent-copy-there.md)). For a Personal Account it
   files none: the client APPENDs one over IMAP into whichever Sent it was set up with, which for another User's
   Personal Account reached by a Grant is usually the sender's own. A client logged in acting as the Shared Account
   (`imap` X3) finds that Account's Sent and must be set to keep no copy of its own, or the Sent holds two.
8. FUTURERELEASE (RFC 4865) is not offered; its parameters on MAIL are refused.
9. An SMTP Submission is created with no undo window, so nothing can cancel it once DATA ends.
10. `cubby share list` and `share delete` (Share links, `/admin/shares`); there is no create.
11. `Share/set` through `jmap_request`, with a file of at most 144,000 bytes from `upload_blob`.
12. Create only; no update or delete.
13. The client builds the MDN and submits it; the server counts it against the hourly MDN cap. The one-per-Email rule
    (`jmap` MDN4) is JMAP's.

## Filtering, auto-reply and storage

| Function | JMAP | IMAP/SMTP | CLI | MCP | Evidence |
|---|---|---|---|---|---|
| Sieve scripts | yes | no (14) | no | yes (J) | `SieveScript/*`, admin only (`jmap` V1); no ManageSieve listener |
| Vacation response | yes | no (14) | no | yes (J) | `VacationResponse/set` (members may edit, CONTEXT.md Role); `jmap` V3 |
| Quota usage | yes | yes | no | yes (J) | `Quota/get` (`jmap` U1); IMAP GETQUOTAROOT (`imap` Q1, none for a sharee) |
| Download attachments and blobs | yes | yes | partial (1) | partial (15) | download route, `Blob/get`; IMAP FETCH BODY[part], BINARY; MCP `download_blob` |
| Upload blobs | yes | n/a (16) | no | partial (15) | upload route, `Blob/upload` (`jmap` B2); MCP `upload_blob` |
| Change notifications (push) | yes | partial (17) | no | no | EventSource, WebSocket, Web Push, Email Delivery Push (`jmap` P1 to P9); IDLE (`imap` D1, D2); no notification in `packages/cli/src/mcp.ts` |

14. ManageSieve (RFC 5804) is the protocol mail clients use for both; Cubby has no listener for it.
15. `download_blob` returns a binary of at most 144,000 bytes and text cut at 200,000; `upload_blob` takes at most
    144,000 bytes ([ADR 0055](adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md)).
16. IMAP uploads only whole messages, by APPEND.
17. IDLE reports the selected Mailbox only; NOTIFY (RFC 5465) is not offered (`imap` X2), and iOS Mail gets no
    background push (`imap` D2).

## Import and export

| Function | JMAP | IMAP/SMTP | CLI | MCP | DAV | Evidence |
|---|---|---|---|---|---|---|
| Import messages the client holds | yes | yes | yes | partial (15) | n/a | `Email/import` (`jmap` E2, E12); IMAP APPEND (`imap` W4); `push-mbox`, `push-maildir` |
| Pull mail from another IMAP server | yes | n/a | partial (18) | yes (J) | n/a | `Import/set`, member Role (`packages/jmap/src/mail/import.ts`); `cubby account import start` |
| Export mail | yes | yes | yes | partial (15) | n/a | download route; IMAP FETCH; `cubby account export` (JMAP as the credential) |
| Import and export contacts | yes (19) | n/a | yes | yes (J) | yes | `ContactCard/set`; `cubby account import-contacts`, `account export --contacts`; CardDAV GET and PUT |
| Import and export calendars | partial (20) | n/a | no | partial (20) | yes | `CalendarEvent/parse` (`jmap` CAL14); CalDAV GET and PUT of `.ics` |

18. `POST /admin/accounts/<id>/import/start` needs the Operator; an Account member starts the same pull through
    `Import/set`.
19. As JSContact; the server converts no vCard over JMAP. The CLI converts (`packages/vcard`).
20. `CalendarEvent/parse` reads iCalendar into JSCalendar, then `CalendarEvent/set` stores it; nothing writes iCalendar
    out over JMAP. No CLI command touches calendars.

## Contacts

| Function | JMAP | CLI | MCP | CardDAV | Evidence |
|---|---|---|---|---|---|
| List Address books | yes | no | yes | yes | `AddressBook/get`; MCP `list_address_books`; CardDAV Depth 1 PROPFIND of the home |
| Create, rename and delete Address books | yes | no | yes (J) | partial (21) | `AddressBook/set` (`jmap` K3); `carddav` M1, R5 |
| Read and search cards | yes | partial (22) | yes | yes | `ContactCard/query` (`jmap` K7); MCP `search_contacts`, `read_contact`; `carddav` P1 to P4 |
| Create, update and delete cards | yes | partial (23) | yes | yes | `ContactCard/set`; MCP `create_contact`, `update_contact`, `delete_contact`; `import-contacts`; CardDAV PUT, DELETE (`carddav` M4, M9) |

21. PROPPATCH renames a book; MKCOL and DELETE of a book are 403.
22. `account export --contacts` writes every book; there is no search.
23. `import-contacts` creates cards; a card whose `UID` the Account holds is left as it is, and nothing deletes one.

## Calendars

| Function | JMAP | CLI | MCP | CalDAV | Evidence |
|---|---|---|---|---|---|
| List Calendars | yes | no | yes | yes | `Calendar/get`; MCP `list_calendars`; `caldav` D3 |
| Create, rename and delete Calendars | yes | no | yes (J) | partial (24) | `Calendar/set` (`jmap` CAL1); `caldav` M1, M2, R1 |
| Read, query and expand events | yes | no | yes | yes | `CalendarEvent/query` (`jmap` CAL11, CAL12); MCP `search_events`, `read_event`; `caldav` P1 to P5 |
| Create, update and delete events | yes | no | yes | yes | `CalendarEvent/set`; MCP `create_event`, `update_event`, `delete_event`; `caldav` M4 to M9 (VEVENT only) |
| Send invitations and replies (iTIP over iMIP) | yes | no | yes (J) | yes | `jmap` CAL5; `caldav` S4 to S6 (`scheduleRows` in `packages/store/src/calendars/event-dav-store.ts`) |
| Notifications of others' changes | yes | no | yes (J) | no | `CalendarEventNotification/*` (`jmap` CAL7); the CalDAV Inbox is always empty (`caldav` S2) |
| Read another User's free/busy | yes | no | yes (J) | yes | `Principal/getAvailability` (`jmap` FB1 to FB5); Outbox POST (`caldav` S7, `packages/worker/src/dav/outbox.ts`) |

24. Cloudflare's edge answers MKCALENDAR with 501, so a Calendar cannot be made over CalDAV; PROPPATCH renames one and
    DELETE removes it, though Apple's apps offer no Delete (`docs/checklists/caldav-apple.md`).

## Sharing and access

| Function | JMAP | IMAP/SMTP | CLI | MCP | DAV | Evidence |
|---|---|---|---|---|---|---|
| Give, change or revoke a Grant on an Account | yes | n/a (25) | yes (26) | yes | no | `Grant/set` (`jmap` GR3); MCP `set_grant`; `cubby grant create`, `patch`, `delete` (`/admin/grants`); `shareWith` lists no Grant (`jmap` SH9) |
| List who holds Grants on an Account | yes | partial (25) | yes (26) | yes | no | `Grant/get` (`jmap` GR1); MCP `list_grants`; GETACL lists Grant holders (`imap` A1); `cubby grant list` |
| Share a Mailbox with a User, change or revoke it | yes | yes (27) | no | yes (J) | n/a | `Mailbox` `shareWith` (`jmap` M10, M12); SETACL, DELETEACL (`imap` A3) |
| Share a Calendar or Address book | yes | n/a | no | yes (J) | no | `shareWith` (`jmap` K1, CAL1); `caldav` D3, `carddav` D5 |
| See the shares on a collection | yes | yes (28) | partial (29) | yes (J) | no | `shareWith`; GETACL, LISTRIGHTS (`imap` A1, A2); `cubby object-share list` |
| See what is shared with me, and be told of changes | yes | partial (30) | no | yes | no | Session accounts (`jmap` SH4, SH5), `ShareNotification/*` (`jmap` SH11); IMAP NAMESPACE (`imap` N1); MCP `session` |
| Find Users to share with | yes | no (31) | partial (32) | yes (J) | no | `Principal/query` (`jmap` SH2, SH3); `carddav` R3 |
| Work in a Shared Account reached by a Grant | yes | yes | partial (33) | yes | no | Session; `Shared Folders/<label>/`, or a login acting as the Account with its own Sent, Drafts and Trash (`imap` N1, X3); `accountId` on every MCP tool; `caldav` D3, `carddav` D5 |
| Work in a Mailbox shared with me | yes | yes | partial (33) | yes | n/a | `jmap` M10, M11; `imap` A2, W8 |
| Use a shared Calendar or Address book | yes | n/a | partial (33) | yes | no | `jmap` K1, CAL1, SH6; MCP's calendar and contact tools with `accountId`; `caldav` D3, `carddav` D5 |
| Send as a Shared Account's Identity | yes | yes | no | yes | n/a | `jmap` S6, S7; `smtp` E1; `send_email` with `accountId` |
| Send on behalf (From the shared address, Sender the User) | no | no | no | no | n/a | `jmap` S6 (Sender must be the same Identity); `smtp` E1 |
| Own `$seen` and subscriptions in a shared Account | yes | yes | n/a | yes | n/a | `jmap` E9, M8, M9; IMAP `\Seen`, SUBSCRIBE ([ADR 0024](adr/0024-per-user-seen-overlay.md)) |

25. An IMAP ACL names one Mailbox; a Grant is the whole Account and SETACL cannot change it
    ([ADR 0038](adr/0038-imap-names-namespaces-labels-flattened-shares-and-slashes.md)). GETACL lists the Grant holders
    with the Mailbox's ACL, read only, but needs `a`, so only an admin sees them
    ([ADR 0069](adr/0069-grants-are-a-jmap-type-of-their-own.md)).
26. The Operator, or an admin of the Account by Grant; a scoped app password is refused the admin API.
27. A share whose sharee the caller cannot see is not removed over IMAP (`imap` A3, [ADR
    0057](adr/0057-mailbox-shares-write-through-their-letters.md) D12); JMAP removes it.
28. Mailboxes only.
29. `cubby object-share list` and `delete` call `/admin/object-shares`, which lists an Account's shares and revokes
    one for the Operator only (`packages/worker/src/admin/object-shares.ts`). `cubby share` is about Share links, not
    Object shares.
30. A shared Account appears as a namespace subtree; IMAP has no ShareNotification, so a change of rights shows only as
    folders appearing or going.
31. SETACL takes a User's Primary Address typed in full; nothing lists Users.
32. `cubby user list` is the Operator's.
33. Through `account export` and the imports, given the Account's id; the CLI has no command that reads or writes
    single items.

## Your own account

| Function | JMAP | IMAP/SMTP | CLI | MCP | DAV | Evidence |
|---|---|---|---|---|---|---|
| Create, list and revoke your own app passwords | no | n/a | partial (34) | no | n/a | `/account/*` in `packages/worker/src/http/app.ts`; `packages/cli/README.md` |
| Account settings: name, undo window, spam thresholds, invitation auto-add, time zone, share limit | partial (35) | n/a | yes (36) | partial (35) | no | `ACCOUNT_ADMIN_PATCHES` in `packages/worker/src/admin/service.ts`; `Principal/set` (`jmap` SH1) |

34. `cubby app-password` calls the Operator routes with `--user-id`, so it works only for an Operator. Anyone else
    reaches `/account/app-passwords` only with a session token from a Cloudflare Access login, which no Cubby route
    besides that HTTP API uses.
35. Only the User's own time zone, by `Principal/set` on their Principal.
36. `cubby account patch` by the Operator, or by an admin of the Account for the listed keys.

## Operator administration

Protocols do not carry these; the admin HTTP API ([admin-api.md](admin-api.md)) does, and the CLI wraps it. MCP speaks JMAP only, so its column is
`no` unless a JMAP method does the same thing.

| Function | CLI | Admin API | MCP | Evidence |
|---|---|---|---|---|
| Bootstrap the first Operator | yes | yes | no | `cubby setup`; `/admin/setup` with the bootstrap token |
| Provision Cloudflare resources | yes | n/a (37) | no | `cubby setup infra` (`packages/cli/src/infra.ts`) |
| Health check | yes | partial (38) | no | `cubby doctor` (`packages/cli/src/doctor.ts`) |
| Domains: plan, apply, check, catch-all, remove | yes | yes | no | `cubby domain`; `/admin/domains` |
| Users: create, read, patch, delete | yes | yes | no | `cubby user`; `/admin/users` |
| Accounts: create, read, patch, delete, undelete | yes | yes | no | `cubby account`; `/admin/accounts` |
| Addresses: create, move, delete | yes | yes | no | `cubby address`; `/admin/addresses` (Account admins too, a move an admin of both Accounts, [ADR 0070](adr/0070-an-accounts-admins-manage-its-addresses.md)) |
| Grants | yes | yes | yes | `cubby grant`; `/admin/grants` (Account admins too); `list_grants`, `set_grant` over `Grant/*` as a member or admin |
| Object shares across the server: list, revoke | yes | yes | no | `cubby object-share list`, `delete`; `/admin/object-shares` (`packages/worker/src/admin/object-shares.ts`) |
| Share links: list, delete | yes | yes | yes (J) | `cubby share`; `/admin/shares`; `Share/set` as a member |
| App passwords of any User | yes | yes | no | `cubby app-password`; `/admin/app-passwords` |
| Backups: take, list | yes | yes | no | `cubby account backup`, `backups`; `restoreRoute` |
| Restores: from a backup, to a point in time, undo | yes | yes | no | `cubby account restore`; [docs/ops/](ops/) |
| Moves | yes | yes | no | `cubby account move`; `placementRoute` |
| Legal hold, unsuspend | yes | yes | no | `cubby account hold`, `unhold`, `unsuspend` |
| Suspend an Account's sending by hand | yes | yes | no | `cubby account suspend`; `unsuspend` lifts it |
| Server-side IMAP pull import | yes | yes | yes (J) | `cubby account import`; `Import/set` as a member |
| Directory status, restore, switch | yes | yes | no | `cubby directory`; [docs/ops/](ops/) |
| Server settings | yes | yes | no | `cubby settings`; `/admin/settings` |
| Metrics | yes | yes | no | `cubby metrics`; `metricsView` |
| Audit log | yes | yes | no | `cubby audit list`; `/admin/audit` |
| Message trace: switch on and off, download | yes | yes | no | `cubby account trace on`, `off`, `get`; `GET /admin/accounts/:id/trace` in `packages/worker/src/http/app.ts` |
| Placement report | partial (39) | yes | no | `GET /admin/placement` |
| Record the deployed Worker version, roll back | yes | yes | no | `bun run deploy`; `/admin/worker-versions` |
| Deploy the TLS relay | yes | n/a | no | `cubby relay deploy` |
| Apple configuration profile | yes | n/a | no | `cubby address mobileconfig` |

37. It calls Cloudflare's API, not Cubby's.
38. The API answers the parts (`/admin/domains`, `/admin/placement`, `/admin/settings`); the checks are the CLI's.
39. Only inside `cubby doctor`.

## Totals

| Route | yes | partial | no | n/a | unknown |
|---|---|---|---|---|---|
| JMAP | 57 | 2 | 2 | 0 | 0 |
| IMAP/SMTP | 27 | 5 | 7 | 11 | 0 |
| CLI | 7 | 13 | 40 | 1 | 0 |
| MCP | 50 | 8 | 3 | 0 | 0 |
| CalDAV and CardDAV | 10 | 2 | 10 | 9 | 0 |

The user-facing tables only, 61 rows; `yes (J)` counts as yes. Of MCP's 50, 23 are typed tools and 27 are
`jmap_request`. In the Operator table the CLI has 25 yes and 1 partial; the admin API 22 yes, 1 partial and 3
n/a; MCP 1 yes, Grants through `list_grants` and `set_grant` as a member or admin, and 2 yes (J), both through methods
any Account member has.

# Part 2. Shared mailboxes today

## The model

A shared mailbox is a **Shared Account**: an Account with no owning User, reached only through Grants (CONTEXT.md). A
**Grant** gives one User one Role over a whole Account: reader, member (read, change, send) or admin (member plus
Grants, Identities and Sieve). An **Object share** gives one User one Mailbox, Calendar or Address book of another
Account, with that collection's rights; it comes on top of any Grant, and the User holds the union of both
([ADR 0031](adr/0031-objects-are-shared-per-collection-on-top-of-account-grants.md)). A Mailbox share carries RFC 4314
letters `l r s w i t e k x`, never `p` (submit) or `a` (share on) ([ADR
0057](adr/0057-mailbox-shares-write-through-their-letters.md)). A Share link is unrelated: an expiring download link.

Who sees what. A Grant holder sees every Mailbox of the Account. A sharee with shares alone sees an Email only while it
is in a Mailbox they read, and a Thread only through those Emails; anything else answers as nonexistent (`jmap` M11,
SH6). Every Keyword is shared but `$seen`, which each User keeps over the shared value, and `isSubscribed` is each
User's own; a Grant holder on a Shared Account starts with every Mailbox subscribed, one on another User's Personal
Account with none, and a sharee with each Mailbox shared with them (`jmap` E9, M8;
[ADR 0015](adr/0015-per-user-mailbox-state-and-buffered-limits.md), [ADR 0024](adr/0024-per-user-seen-overlay.md)).
Calendars keep per-User names, colors, alerts and `isSubscribed` the same way, and Address books their `isSubscribed`,
with the same subscription defaults (`jmap` CAL2, K2).

In JMAP the Session always lists an Account reached by a Grant, and one reached by shares alone only while the sharee
is subscribed to something in it (`jmap` SH4, SH5). `myRights` is the union; `mail:share`, which shares Mailboxes,
is advertised only where the caller is admin (`jmap` M12). A sharee is served only the shared types' methods, their
states move with every change of the type in the Account (`jmap` SH7), and they get no Email Delivery Push ([ADR
0033](adr/0033-mailbox-shares-see-an-email-through-its-memberships.md)).

In IMAP another User's Personal Account appears under `Other Users/<their Primary Address>/` and a Shared Account under
`Shared Folders/<label>/`, the label its oldest Address. A sharee sees only the shared Mailboxes, each whose parent they
cannot read at the top of the Account's level. MYRIGHTS, GETACL, LISTRIGHTS and SETACL are views and writes of the
same letters as `shareWith`. COPY and MOVE work across Accounts (`imap` N1, A1 to A3, W8). A login whose AUTHENTICATE
PLAIN authzid is a Shared Account's label acts as that Account: it is the session's Personal namespace, with special
use on its role Mailboxes, and its only Account (`imap` X3, N1;
[ADR 0071](adr/0071-an-imap-login-may-act-as-a-shared-account.md)).

Sending. A member or admin of a Shared Account sends as its Identities over JMAP, SMTP (`smtp` E1) and MCP. From and
Sender must both be that Identity, so there is no "on behalf of" (`jmap` S6). A sharee never sends or schedules as the
owner: a share never carries `p`, and `sendSchedulingMessages` is `forbidden` for them (`jmap` SH14). SMTP DSNs go to
the sending Account's Inbox (`smtp` R1).

CalDAV and CardDAV serve only the caller's own Personal Account. Shared Calendars and Address books, and every Account
reached by a Grant, are left out (`caldav` D3, `carddav` D5).

Making one. The Operator creates the Shared Account (`cubby account create`) and gives its first admin a Grant
(`cubby grant create`); the Operator or that admin then adds its Addresses (`cubby address create`, [ADR
0070](adr/0070-an-accounts-admins-manage-its-addresses.md)). Its first Address becomes its first Identity, named with the Account's display
name ([ADR 0067](adr/0067-a-shared-accounts-first-address-makes-its-first-identity.md)), so its members can send at
once. An admin of it renames that Identity or adds others (`Identity/set`, or `cubby identity create --account-id`) and
gives further Grants through JMAP's `Grant/set`, MCP's `set_grant` or the CLI; every member lists them with
`Grant/get` ([ADR 0069](adr/0069-grants-are-a-jmap-type-of-their-own.md)).

## What stops them being first class

1. **Only the Operator can create one, and only from the CLI or the admin API.** Account creation needs the Operator
   (`authorize`); once it exists, its admins add, move and remove its Addresses, but only through the CLI or the admin
   API. No JMAP, IMAP or MCP route creates an Account or adds an Address.
2. **Grants are Cubby's own JMAP type.** Every member lists a Shared Account's Grants with `Grant/get` and its admin
   changes them with `Grant/set` (`jmap` GR1 to GR3; MCP `list_grants`, `set_grant`), but only a client that speaks
   `urn:cubby:ext:grants` shows them: Bulwark's sharing dialog reads `shareWith`, which lists no Grants (`jmap` SH9).
   Over IMAP, GETACL lists the Grant holders to an admin alone, and SETACL cannot change a Grant (`imap` A1, A3).
3. **Most IMAP clients cannot find a Shared Account's Sent, Drafts, Trash or Junk.** Special use is shown in the
   Personal namespace only (`imap` N8). A login acting as the Shared Account, by an AUTHENTICATE PLAIN authzid, has it
   as the Personal namespace with its role Mailboxes marked (`imap` X3, N1), but only a client that can send an
   authzid can log in so: neomutt built with Cyrus or GNU SASL, not mutt as Ubuntu packages it, Thunderbird, Apple
   Mail, iOS Mail or aerc. The others keep their drafts, their own Sent copy and their deletions in the User's own
   Account. A reply sent from the shared address is in the shared Sent all the same: SMTP files a copy there (`smtp`
   E5), as JMAP and MCP do.
4. **Apple Calendar and Contacts see nothing shared.** A team's Calendar and Address book, and anything shared with a
   User, are reachable over JMAP only (`caldav` D3, `carddav` D5).
5. **A Shared Account is no Principal.** It cannot be offered free/busy (`jmap` FB2), and nothing can be shared with a
   team, only with single Users (`jmap` SH2).
6. **No send on behalf.** A member cannot send From the shared address with themselves as Sender (`jmap` S6, `smtp`
   E1); the recipient cannot tell who on the team answered.
7. **A sharee is a lesser member.** They get no Email Delivery Push, cannot Email/copy or Email/import into a shared
   Mailbox (`jmap` SH12), cannot IMAP COPY into one from another Account even holding `i` (`imap` W8), see no quota
   (`imap` Q1), and their states move with changes they cannot see (`jmap` SH7). Some of this is by design (no `p`);
   the copy refusals are not.
8. **Uneven per protocol.** IMAP removes no share whose sharee the caller cannot see (`imap` A3) and has no
   ShareNotification; IMAP spam labels train nothing, by design (Part 1, note 4); `cubby object-share` lists and revokes
   Object shares for the Operator only (Part 1, note 29).
9. **Manual checks lag the routes.** The IMAP checklists cover reading and marking read in shared folders
   (`docs/checklists/imap-thunderbird.md`, `imap-apple-mail.md`), Thunderbird covers a Grant holder's first
   subscription state, and Bulwark covers per-User `$seen` (`docs/checklists/bulwark.md`). The Thunderbird SMTP
   checklist has a step for sending from a Shared Account into its Sent (`docs/checklists/smtp-thunderbird.md`), not
   yet run.

# Part 3. Gaps

Ordered by how much each blocks the two goals; the size is a guess (S a day or two, M a week or so, L more, or a new
ADR first).

1. The CLI performs no single mail operation: no list, search, read, flag, move, delete, Mailbox change, draft or send
   (CLI; L, though MCP's typed tools in `packages/cli/src/mcp.ts` show the shape).
2. Shared Account creation is the Operator's alone, from the CLI or admin API; its admins manage its Addresses, and
   so its first Identity, only there too (CLI, admin API, JMAP, MCP; M).
3. CalDAV and CardDAV serve no shared Calendar or Address book and no Grant Account (DAV; L, ADR 0061 asks for its own
   ADR).
4. IMAP clients that cannot send a SASL authzid (Thunderbird, Apple Mail, iOS Mail, aerc) cannot log in acting as a
   Shared Account, so they keep its drafts, their own Sent copy and deletions in the User's own Account; LOGIN has no
   username form for it ([ADR 0071](adr/0071-an-imap-login-may-act-as-a-shared-account.md); IMAP; S, a decision on
   the username form first).
5. App passwords: non-Operators manage their own only with an Access session token; not through the CLI, JMAP or MCP
   (CLI, JMAP, MCP; M, since ADR 0001 deliberately keeps app passwords from minting others).
6. Sieve and vacation unreachable from IMAP clients (no ManageSieve) and from the CLI (IMAP, CLI; L for ManageSieve
   behind the relay, S for CLI commands over JMAP).
7. Held send and undo absent over SMTP: no FUTURERELEASE, no undo window (SMTP; M).
8. MCP has no typed tools for Sieve, vacation, Object shares, drafts, deletes of mail, invitations, or Calendars and
   Address books themselves (create, rename, share, delete): they go through raw `jmap_request`, and blobs stop at
   144,000 bytes (MCP; M). Events and contacts have typed tools.
9. Calendars cannot be exported as iCalendar over JMAP or handled by the CLI at all (JMAP, CLI; M).
10. Calendars and Address books cannot be created over DAV: MKCALENDAR stops at Cloudflare's edge, MKCOL is 403
    (DAV; M).
11. Push: IMAP has no NOTIFY, MCP has no notifications, the CLI none (IMAP, MCP, CLI; M).
12. Shared Accounts are not Principals: no team free/busy, no sharing with a team (JMAP, DAV; L).
13. Sharee limits beyond the design: no Email Delivery Push, no Email/copy or import into a shared Mailbox, no IMAP COPY
    into one across Accounts (JMAP, IMAP; M).
14. No send on behalf with a Sender field (JMAP, SMTP; M, needs a decision on DKIM and DMARC alignment).
