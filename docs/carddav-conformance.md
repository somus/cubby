# Where Cubby departs from the CardDAV specs

Part 1 lists every place where Cubby's CardDAV server departs from one of these specs, narrows it, extends it or picks
one reading of it, with the reason:

- RFC 6352;
- the WebDAV RFCs it builds on (RFC 4918, RFC 3744, RFC 5397, RFC 6578, RFC 6764).

Part 2 says how CardDAV is verified, since no maintained conformance suite exists. Update an item here in the same
commit as a change to the behaviour it describes. The decision behind the whole surface is
[ADR 0061](adr/0061-caldav-and-carddav-convert-the-stored-json-on-every-read.md); the JMAP counterpart for contacts
is [jmap-conformance.md](jmap-conformance.md).

This document describes the code. RFC quotes are from the rfc-editor.org text. CardDAV serves the authenticated User's
Personal Account's own Address books under `/dav/`, from the stored JSContact cards, written as vCard on every read.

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
| D1 | The `DAV` header is `1, 3, access-control, calendar-access, calendar-auto-schedule, addressbook`, on OPTIONS and every PROPFIND | RFC 4918 §10.1, RFC 6352 §6.1 | Interpretation |
| D2 | OPTIONS is behind the auth gate: without credentials it is a 401 Basic challenge | RFC 4918 §9.1 | Interpretation |
| D3 | `/.well-known/carddav` answers a 301 to `/dav/` on the canonical host, unauthenticated, for any method | RFC 6764 §5 | Interpretation |
| D4 | Basic with an app password, the username one of the User's Personal Addresses; a read-only one is refused every write at the edge and a restricted one each write its Permissions do not allow, one without the Personal Account or holding `mail:send` alone everything | RFC 6352 §13 | Extension |
| D5 | Only the caller's own Personal Account; no shared books, delegation or other Accounts | RFC 6352 §7 | Narrowing |
| D6 | A collection is found without its closing slash and always answered under it | RFC 4918 §5.2 | Interpretation |
| D7 | No CORS on `/dav/` | none | Interpretation |
| R1 | `calendar-home-set` names the CalDAV home, served by the same routes | RFC 4791 §6.2.1 | Interpretation |
| R2 | `getlastmodified` and `getcontentlength` are 404 on every card | RFC 4918 §15.4, §15.7 | Deviation |
| R3 | `principal-collection-set` names `/dav/principals/`, which is not served; no principal search reports | RFC 3744 §5.8, §9 | Narrowing |
| R4 | The iOS principal properties are answered empty or 404, never failing the PROPFIND | RFC 4791, RFC 6638, Calendar Server | Interpretation |
| R5 | No dead properties: PROPPATCH changes a book's `displayname` and `addressbook-description` and `CS:me-card` on the principal or the home, and nothing else | RFC 4918 §9.2 | Narrowing |
| R6 | `getctag` moves with any card or book of the Account, not only the book's own | Calendar Server | Interpretation |
| R7 | A sync token is the book's URL on `cubby.invalid` with the position in its query | RFC 6578 §4 | Interpretation |
| R8 | `max-resource-size` is 1 MiB, the PUT body limit; the stored card's own limit is 256 KiB of JSON | RFC 6352 §6.2.3 | Interpretation |
| M1 | MKCOL and DELETE of a collection are 403; MOVE, COPY, LOCK, UNLOCK, ACL and the rest 405 | RFC 6352 §6.3.1, RFC 4918 | Narrowing |
| M2 | PROPFIND Depth `infinity`, and a PROPFIND of a collection without Depth, is 403 `propfind-finite-depth` | RFC 4918 §9.1 | Interpretation |
| M3 | A PUT never returns an ETag | RFC 6352 §6.3.2.3 | Interpretation |
| M4 | A PUT merges into the stored card: what reached the client only as JSPROP survives a client that drops it | RFC 6352 §6.3.2 | Interpretation |
| M5 | A UID is unique in the whole Account; `no-uid-conflict` is a 409 naming the card that holds it | RFC 6352 §6.3.2.1 | Narrowing |
| M6 | A new card cannot take a name of the form `<id>.vcf` (403) | none | Extension |
| M7 | The status of each refused write | RFC 6352 §6.3.2.1, RFC 4331 | Interpretation |
| M8 | If-None-Match is honoured only as `*`; If-Match compares one strong ETag | RFC 9110 §13.1 | Narrowing |
| M9 | DELETE takes the card out of this book; it is destroyed only when in no other | RFC 4918 §9.6 | Interpretation |
| P1 | sync-collection: a first sync lists by id; at most 1,000 changes a response, then 507; a client `limit` it would pass is a 507 | RFC 6578 §3.6, §3.7 | Interpretation |
| P2 | addressbook-multiget reads hrefs in the target book only, at most 1,000 | RFC 6352 §8.7 | Narrowing |
| P3 | addressbook-query filters the served vCard text; `i;unicode-casemap` is approximated; at most 1,000 matches | RFC 6352 §8.6, §10.5 | Deviation |
| P4 | `address-data` returns the whole card: its `prop` children are ignored | RFC 6352 §10.4 | Narrowing |
| P5 | expand-property on any resource, the hrefs it follows only within `/dav/` | RFC 3253 §3.8 | Interpretation |
| P6 | Other reports are 403 `supported-report` | RFC 3253 §3.6 | Narrowing |
| V1 | vCard 3.0 by default; 4.0 when `Accept` or `address-data` asks | RFC 6352 §5.1.1 | Interpretation |
| V2 | What vCard 3.0 cannot carry goes out as JSPROP only | RFC 9555 §3.3.1 | Interpretation |
| V3 | What the reader changes or drops of Apple's vCards | RFC 6350, Apple | Interpretation |
| V4 | The limits a PUT's vCard is read under | RFC 6352 §6.3.2.1 | Narrowing |

## Discovery and the session

### D1. The DAV header

- RFC 6352 §6.1: a server supporting CardDAV "MUST include `addressbook` as a field in the DAV response header from an OPTIONS request".
- Cubby: `DAV: 1, 3, access-control, calendar-access, calendar-auto-schedule, addressbook` on OPTIONS and on every PROPFIND response, the 403 for Depth `infinity` included: one router serves CalDAV and CardDAV (`caldav-conformance.md`). `extended-mkcol` is not offered (ADR 0061, Platform facts). OPTIONS answers `Allow: OPTIONS, GET, HEAD, PUT, DELETE, MOVE, PROPFIND, PROPPATCH, REPORT` for every path; MOVE is for an event alone (`caldav-conformance.md` M9).
- Code: `packages/worker/src/dav/carddav.ts` (`DAV_HEADER`, `ALLOW`, `serveDav`).

### D2. OPTIONS behind the auth gate

- Neither RFC 4918 nor RFC 6352 asks for OPTIONS without credentials; the only unauthenticated OPTIONS a server must answer is a CORS preflight, and `/dav/` answers no CORS (D7).
- Cubby: OPTIONS without credentials is the gate's 401 with `WWW-Authenticate: Basic realm="cubby", Bearer realm="cubby"`, as every other `/dav/` request is. A scope without the Personal Account gets 403 on OPTIONS too (D4).
- Why: ADR 0061, Platform facts: a client answered 401 with a Basic challenge sends the request again with credentials.
- Effect on clients: none expected; `docs/checklists/carddav-apple.md` confirms Apple's discovery completes with it.
- Code: `packages/worker/src/http/app.ts` (the `*` auth middleware, `davRoute`).

### D3. The well-known redirect

- RFC 6764 §5: a server "MUST" redirect `/.well-known/carddav` to the context path, and the well-known URI is not itself the endpoint.
- Cubby:
  - Any method on `/.well-known/carddav` or below it is a 301 to `https://<canonicalHost>/dav/` (to `/dav/` on the request's host while `canonicalHost` is unset).
  - It answers before the auth gate: the redirect names no User and leaks nothing, and a Domain's own `/.well-known/carddav*` Worker route (`discoveryRecords`) cannot serve `/dav/` itself.
  - There is no `_carddavs._tcp` SRV record (RFC 6764): Cloudflare rewrites an SRV target that is proxied, as the canonical host is, to a name that reaches nothing. So a client falls back to the well-known URI on the Domain (RFC 6764 §6, ADR 0062).
  - iOS (27.2, measured 2026-12-03) follows the redirect but then sends the principal's requests to the host the user typed, keeping their paths, even when the href is absolute. The Domain serves no `/dav/`, so on iOS the server to enter by hand is the canonical host.
  - Profiles from `cubby address mobileconfig` name the canonical host and are not affected.
- Effect on clients: Apple's PROPFIND to the well-known URI follows the redirect.
- Code: `packages/worker/src/http/app.ts` (`davWellKnown`), `packages/worker/src/admin/cloudflare.ts` (`discoveryRecords`).

### D4. App passwords and their scopes

- RFC 6352 §13 leaves authentication to the server, over TLS.
- Cubby: Basic with an app password (ADR 0006), the username one of the User's Personal Addresses, or Bearer. The Access login (`/auth/login`, the only path the Access application covers) plays no part.
  - Under ADR 0056, a read-only app password is refused every write (PUT, DELETE, PROPPATCH, MKCOL, MKCALENDAR, MOVE, COPY) at the edge, before the Account.
    - The refusal is 403 with `DAV:need-privileges` naming `write-content` or, for PROPPATCH, `write-properties` and, for MOVE, `unbind`.
    - Its `current-user-privilege-set` is `read` and `read-current-user-privilege-set` alone.
  - A password restricted to named Permissions ([ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)) writes cards, books and the me-card only with `contacts:write`, and events and Calendars only with `calendars:write`.
    - The edge refuses a write to a resource of the other kind as it refuses a read-only password's.
    - The Account refuses each op the Permissions do not allow (`DAV_OP_NEEDS`).
    - Its `current-user-privilege-set` is `read` and `read-current-user-privilege-set` alone where it may not write.
  - OPTIONS, PROPFIND, REPORT, GET and HEAD need only `read`.
  - Two passwords get 403 on every `/dav/` request:
    - one whose scope leaves out the Personal Account, as IMAP refuses it a login (`imap-conformance.md` X5);
    - one holding `mail:send` alone, which sends over SMTP submission only. Its body is the plain text `This app password may only send mail`, as the other's is its own sentence.
- Effect on clients: configure the account with the address and an app password. A read-only password's edits show as failing on macOS and iOS, and a restricted one's where it lacks the Permission.
- Code: `packages/worker/src/http/app.ts` (`davRoute`), `packages/worker/src/dav/carddav.ts` (`needPrivileges`, `privilegesOf`, `WRITE_NEEDS`), `packages/worker/src/dav/ops.ts` (`DAV_OP_NEEDS`), `packages/worker/src/account/dav.ts` (`answerDav`, which refuses again).

### D5. The Personal Account alone

- Cubby: `/dav/principals/<accountId>/` and `/dav/<accountId>/addressbooks/` exist only for the caller's own Personal Account id; any other id is 404. Address books shared with the User, Shared Accounts and proxy delegation are left out (ADR 0061, Scope of v1).
- Effect on clients: Contacts shows the User's own books; shared books stay in Bulwark.
- Code: `packages/worker/src/dav/carddav.ts` (`targetOf`).

### D6. Collections and their slash

- RFC 4918 §5.2 lets a server answer a collection's URL without its slash, and every href Cubby writes for a collection ends in one (ADR 0061).
- Cubby: `/dav`, `/dav/principals/<id>`, `/dav/<id>/addressbooks` and `/dav/<id>/addressbooks/<book>` are answered as the collection, with no redirect, and every response names it under the slash. A path below a card, or a card's name with a slash, is 404.
- Why: a redirect of a PROPFIND or REPORT is followed unevenly by clients.
- Code: `packages/worker/src/dav/carddav.ts` (`segmentsOf`, `bookTarget`).

### D7. No CORS

- Cubby: `/dav/` sends no CORS headers and answers no preflight, so a browser's cached Basic credentials cannot ride a cross-site request. Every DAV method but GET needs a preflight (ADR 0061).
- Code: `packages/worker/src/http/app.ts` (CORS is applied to `/jmap/*` and `/.well-known/jmap` only).

## Resources and properties

### R1. calendar-home-set

- Cubby: the principal's `calendar-home-set` is `/dav/<accountId>/calendars/`, the CalDAV home (`caldav-conformance.md` D3).
- Code: `packages/worker/src/dav/carddav.ts` (`COMPUTED`).

### R2. getlastmodified and getcontentlength

- RFC 4918 §15.7: `getlastmodified` "SHOULD" be defined on any resource that returns Last-Modified on GET.
- Cubby: both are 404 on every card, and GET sends no Last-Modified. The length would need every member's vCard written for a listing; the store keeps no modification time a listing can read without the card's JSON.
- Effect on clients: Apple's apps use ETags and `getctag`, not these.
- Code: `packages/dav/src/properties.ts` (`OBJECT`), `packages/worker/src/dav/carddav.ts` (`Session.ownValue`).

### R3. Principal collection and principal search

- Cubby: `principal-collection-set` is `/dav/principals/`, a path that is 404; `principal-property-search`, `principal-search-property-set` and `acl-principal-prop-set` are refused (P6).
- Why: v1 serves one principal, the caller.
- Effect on clients: iOS's delegate search finds nothing.

### R4. iOS principal properties

- Cubby: `group-membership`, `group-member-set`, `alternate-URI-set` and the `calendar-proxy-*-for` sets are empty elements; `principal-address`, `email-address-set`, `dropbox-home-URL` and `notification-URL` are 404. A property no resource kind knows is 404. None fails the PROPFIND. RFC 6638's `calendar-user-address-set`, `calendar-user-type`, `schedule-inbox-URL` and `schedule-outbox-URL` have values (`caldav-conformance.md` S1).
- Code: `packages/dav/src/properties.ts` (`PROPERTIES.principal`).

### R5. PROPPATCH and dead properties

- RFC 4918 §9.2: PROPPATCH "MUST" be atomic, and a server may refuse to store a property.
- Cubby:
  - On an Address book, `displayname` (set only) and `CARDDAV:addressbook-description` (set or remove) are written with one AddressBook update.
  - On the principal or the Address book home, `CS:me-card` is set to a card's href in the User's books (409 for any other href) or removed. The me-card is a `meta` key of the Account (ADR 0061).
  - Every other property is 403, with `DAV:cannot-modify-protected-property` when the resource kind knows it.
  - When any operation fails, nothing is written and the others are 424.
- Effect on clients: a client storing its own dead properties sees them refused.
- Code: `packages/worker/src/dav/carddav.ts` (`patchOf`, `checkPatches`, `applyPatch`), `packages/worker/src/account/dav.ts` (`setBook`, `setMeCard`).

### R6. getctag

- Cubby: an Address book's `CS:getctag` is the Account's ContactCard and AddressBook states, so a change to any card or book moves every book's ctag (ADR 0061: `cards` carries no book).
- Effect on clients: a change in one book makes a client re-check the others; the sync or ETag listing that follows finds nothing changed there.
- Code: `packages/worker/src/account/dav.ts` (`books`).

### R7. Sync tokens

- RFC 6578 §4: a sync token is a URI, opaque to the client.
- Cubby: `https://cubby.invalid/dav/<account>/addressbooks/<book>/?sync=<epoch>-<change>`, with `&card=` and `&listed=` while a sync stands inside one change or a first sync is still listing. Only the path and the query are read back. A token of another book, or malformed, is 403 `DAV:valid-sync-token`. So is one from before a restore (another epoch) or below the removal floor, after which the client syncs in full.
- Code: `packages/worker/src/dav/carddav.ts` (`syncToken`, `positionOf`), `packages/worker/src/account/dav.ts` (`sync`).

### R8. max-resource-size

- Cubby: `CARDDAV:max-resource-size` is 1048576, the PUT body limit. The card is then held to the store's 256 KiB of JSON (ADR 0025), refused with the same condition (M7). The registry once named the property in `DAV:`; RFC 6352 §6.2.3 and RFC 4791 §5.2.5 each define it in their own namespace, which is what it now answers.
- Code: `packages/dav/src/limits.ts` (`LIMITS.body`), `packages/dav/src/properties.ts`.

## Methods

### M1. Refused methods

- RFC 6352 §6.3.1 lets a server refuse to make address books.
- Cubby:
  - MKCOL (and MKCALENDAR, which Cloudflare's edge answers before the Worker anyway, ADR 0061 Platform facts) is 403: Address books are made in Bulwark or over JMAP.
  - DELETE of the root, the principal, the home or a book is 403.
  - MOVE, COPY, LOCK, UNLOCK, ACL, POST and any other method are 405 with `Allow`, as are GET and PUT on a collection.
  - A read-only password's MOVE and COPY are 403 (D4).
- Code: `packages/worker/src/dav/carddav.ts` (`serveDav`).

### M2. PROPFIND depth

- RFC 4918 §9.1: a missing Depth means `infinity`, which a server may refuse with `DAV:propfind-finite-depth`.
- Cubby: Depth `infinity` on a collection, or no Depth header on one, is 403 with that condition; on a card it is Depth 0. A Depth 1 PROPFIND of a book reads its members from the Account 1,000 at a time.
- Code: `packages/worker/src/dav/carddav.ts` (`depthOf`, `bookMembers`).

### M3. No ETag on PUT

- RFC 6352 §6.3.2.3: a server "MUST NOT" return a strong ETag when the stored resource differs from the body sent.
- Cubby: every card is written from its JSON on each read, so the stored form is almost never the bytes sent. A PUT therefore answers 201 or 204 with no ETag at all. GET, a multiget or a sync then gives the ETag, `"<updatedChange>"` of the card.
- Effect on clients: each PUT is followed by a fetch; Apple's apps do this.
- Code: `packages/worker/src/dav/carddav.ts` (`put`).

### M4. A PUT merges

- Cubby: an update replaces each Card property the client sent, and removes what the client was shown as a vCard line and left out. It keeps what the client saw only as JSPROP (V2), so a client that drops JSPROP lines loses nothing. An entry whose PROP-ID the client dropped keeps its Id when unchanged. The client never gets its own bytes back: property order, groups, folding and anything the mapping changes (V3) come back as Cubby writes them.
- Code: `packages/worker/src/account/dav.ts` (`mergeStored`, `idPairing`).

### M5. UIDs

- RFC 6352 §6.3.2.1: a UID must be unique within the address book collection.
- Cubby: unique within the whole Account, as the store holds. A PUT with a UID another card holds, or one changing a card's UID, is 409 with `CARDDAV:no-uid-conflict` holding the href of the card that has it.
- Code: `packages/worker/src/account/dav.ts` (`writeRefusal`, `update`), `packages/worker/src/dav/carddav.ts` (`put`).

### M6. Derived names

- Cubby: a card made over JMAP has no name of its own and is served at `<id>.vcf`. A PUT creating a new card under a name of that form is 403, so a chosen name never shadows a derived one. A card's name is one name in every book that holds it.
- Code: `packages/worker/src/account/dav.ts` (`create`).

### M7. Refused writes

| Refusal | Answer |
|---|---|
| A body that is not UTF-8, or that `cardOf` refuses, or a card the store refuses as invalid | 403 `CARDDAV:valid-address-data` |
| A `Content-Type` other than `text/vcard` or `text/x-vcard` | 403 `CARDDAV:supported-address-data` |
| A body over 1 MiB, or a card over 256 KiB of JSON | 403 `CARDDAV:max-resource-size` |
| The Account's limits | 507 `DAV:quota-not-exceeded` |
| A PUT into a book that does not exist | 409 |
| A new name another card already holds in another book | 409 |
| If-Match or If-None-Match not met | 412 |

- Code: `packages/worker/src/dav/carddav.ts` (`vcardBody`, `writeRefused`).

### M8. Conditional requests

- Cubby:
  - `If-None-Match: *` makes a PUT create only; any other If-None-Match is ignored.
  - If-Match is `*` or one strong ETag, compared with the card's whole; a weak ETag or a list never matches, so it is 412.
  - A DELETE of a missing card is 404 whatever its preconditions (RFC 9110 §13.2.1).
  - GET answers no 304.
- Code: `packages/worker/src/dav/carddav.ts` (`conditionsOf`), `packages/worker/src/account/dav.ts` (`meets`).

### M9. DELETE

- Cubby: DELETE takes the card out of the book in the URL. It is destroyed only when no other book holds it; otherwise it stays in those, under the same name.
- Code: `packages/worker/src/account/dav.ts` (`remove`).

## Reports

### P1. sync-collection

- RFC 6578 §3.6 lets a server truncate with 507 on the collection and a token to continue; §3.7 says a server that cannot honour a client's `limit` answers 507 `DAV:number-of-matches-within-limits`.
- Cubby:
  - An empty token starts a first sync, which lists the book's members by id, 1,000 a response, from the change it started at.
  - Then each sync reads the book's changes since its token, 1,000 a response.
  - Past either, the book's own response is 507 with `number-of-matches-within-limits` and the token continues.
  - A removed card is a 404 response under the name the client chose (the removal record keeps it).
  - A client `limit` below what one response would hold is answered 507 with that condition and nothing else.
  - `sync-level` `infinite` is read as `1`: a book holds no collections.
- Code: `packages/worker/src/dav/carddav.ts` (`syncCollection`), `packages/worker/src/account/dav.ts` (`sync`, `listing`, `changesSince`).

### P2. addressbook-multiget

- Cubby: the hrefs are resolved against the request URL; one naming a card of the target book is read, any other href is a 404 response. At most 1,000 hrefs (more is 413), read from the Account in pages of 4 MiB of card JSON.
- Code: `packages/worker/src/dav/carddav.ts` (`multiget`, `Session.bodies`).

### P3. addressbook-query

- RFC 6352 §10.5: prop-filter, param-filter and text-match over the vCard's properties, with the collations of §8.3.
- Cubby: each card is written in the requested version and the filter runs on that text: property and parameter names compared uppercased without their group, values with backslash escapes undone. `i;octet` compares as is, `i;ascii-casemap` lowercases ASCII, and `i;unicode-casemap` uses JavaScript's `toLowerCase()`, not RFC 5051's full case folding and normalization. The whole book is read, 1,000 cards a page, so a query's work grows with the book. At most the client's `limit` or 1,000 matches are answered; past it the book's response is 507 `number-of-matches-within-limits`.
- Why: Apple's apps do not query; a full RFC 5051 fold is not worth it for other clients.
- Code: `packages/worker/src/dav/query.ts` (`matchesFilter`), `packages/worker/src/dav/carddav.ts` (`query`, `matching`).

### P4. address-data

- RFC 6352 §10.4: `address-data` may name the vCard properties to return.
- Cubby: its `content-type` and `version` are honoured (anything but `text/vcard` 3.0 or 4.0 is 403 `supported-address-data`); its `prop` children are ignored and the whole card is returned.
- Code: `packages/dav/src/requests.ts` (`vcardVersionOf`, `reportSelection`).

### P5. expand-property

- RFC 3253 §3.8, which RFC 6352 §3 makes a MUST.
- Cubby: answered on every resource. Each requested property is answered as PROPFIND would. When it has nested `DAV:property` children, each `DAV:href` in its value becomes a `DAV:response` of the resource it names, with the nested properties, as deep as the body nests. An href outside the caller's `/dav/` tree is a 404 response. The proxy sets iOS expands are empty, so they expand to nothing.
- Code: `packages/dav/src/requests.ts` (`expandPropertiesOf`), `packages/worker/src/dav/carddav.ts` (`expand`, `expandNode`).

### P6. Other reports

- Cubby: sync-collection, addressbook-multiget and addressbook-query run on an Address book only; on another resource, and every report but those and expand-property anywhere, is 403 `DAV:supported-report`. The CalDAV reports run on a Calendar only (`caldav-conformance.md` P6).
- Code: `packages/worker/src/dav/carddav.ts` (`runReport`), `packages/dav/src/requests.ts` (`REPORTS`).

## vCard

### V1. Versions

- RFC 6352 §5.1.1 requires vCard 3.0 support.
- Cubby:
  - GET writes 3.0 unless `Accept` names `text/vcard; version=4.0`, when it writes 4.0 with `version=4.0` in its `Content-Type`.
  - A report writes the version its `address-data` names, 3.0 when none.
  - A PUT is read in either version. The version the client wrote (its `VERSION:4.0` line, else 3.0) tells the merge what the client saw (M4).
  - 3.0 is written in Apple's dialect (`packages/vcard/README.md`).
- Code: `packages/worker/src/dav/carddav.ts` (`acceptedVersion`, `vcardBody`), `packages/vcard/src/write.ts` (`vcardOf`).

### V2. What vCard 3.0 cannot carry

The writer writes the subset's lines, reads them back, and writes every difference as a JSPROP line (RFC 9555 §3.3.1), so "JSPROP only" below means no 3.0 line carries it. Apple's apps keep no JSPROP, so they never show these; the merge (M4) keeps them on the stored card.

- Card level, in both versions: `created`, `language`, `prodId`, `preferredLanguages`, `calendars`, `schedulingAddresses`, `cryptoKeys`, `directories`, `personalInfo`, `speakToAs` (grammatical gender and pronouns) and `localizations`.
- `kind`: an `org` is written as `X-ABShowAs:COMPANY`, any other kind as `X-ADDRESSBOOKSERVER-KIND:<kind>`, `individual` included; whether Contacts honours a kind other than `group` is unverified.
- Name: `surname2` and `generation` components (3.0's N has five fields); `name.sortAs`, `isOrdered`, `defaultSeparator`, phonetics and separator components; components in another order than N's.
- Addresses: the formatted `full` address (3.0's ADR has no LABEL), and so an address with no components; `coordinates`, `timeZone` and component kinds beyond ADR's seven fields. A `label` goes as `X-ABLabel` and a `countryCode` as `X-ABADR`.
- Preference: a `pref` other than 1 on any entry (3.0 writes only `TYPE=pref`).
- Per entry: a nickname's `label`; `organizations[].sortAs`; `units[].sortAs`; `titles[].organizationId`; `links[].mediaType` and `links[].kind`.
- Media: `logo` and `sound` (only a photo is written); a photo's `pref`, `contexts` and `label`.
- Anniversaries: `death`; a year-only, year-month or day-only date (3.0 writes a full date, or month and day as Apple's `1604-MM-DD` with `X-APPLE-OMIT-YEAR`); `place` and `calendarScale`. A wedding goes as `X-ABDATE` labelled `_$!<Anniversary>!$_`.
- Online services: one with no `uri`, and a service's `contexts`. One with a URI goes as `X-SOCIALPROFILE`.
- Relations: anything but a relation with exactly one of the kinds child, friend, parent or spouse, which goes as `X-ABRELATEDNAMES`. Contacts' Brother, Sister, Mother, Father, Manager, Assistant and Partner labels are kept in `vCardProps` and written back as they came.
- Keys: an empty set or map key, or one with a line break, and a vCardProps `X-ABDATE` or `X-ABRELATEDNAMES` that would read back as an anniversary or a relation.

In 4.0 most of these have a line. What 4.0 still writes only as JSPROP is:

- the Card-level list;
- `onlineServices` (no SOCIALPROFILE);
- `relatedTo` (no RELATED);
- an address's `label` (and, by reading the code rather than a test, its `countryCode`);
- the media, anniversary and per-entry members above that 4.0 has no parameter for.

### V3. What the reader changes or drops of Apple's vCards

- Kept in `vCardProps` and written back, their property and parameter names uppercased (`X-ABLabel` as `X-ABLABEL`):
  - PRODID, X-ABUID, X-PHONETIC-\*, IMPP, X-IMAGETYPE, X-IMAGEHASH, 3.0's LABEL;
  - a second FN, N, UID or KIND;
  - a date-only or second REV;
  - `X-ABShowAs` other than COMPANY;
  - an `X-ABDATE` other than the anniversary;
  - an `X-ABRELATEDNAMES` with another label;
  - an `X-ABLabel` in a group with no mapped property.
- Labels come apart: an `X-ABLabel` on NICKNAME, ORG, TITLE, ROLE, NOTE, PHOTO or BDAY stays in `vCardProps` under the old group while the property is mapped without it. Only a group's first `X-ABLabel` is read.
- Mapped and normalized:
  - TYPE values are lowercased, HOME becomes the `private` context, INTERNET and empty values are dropped, `pref` becomes `pref: 1`;
  - on TEL, CELL, FAX, MAIN, PAGER, TEXT, TEXTPHONE, VIDEO and VOICE are features and every other value a context;
  - ORG keeps the first value of each field;
  - N's empty fields go;
  - CATEGORIES merge into one set;
  - NICKNAME splits on commas.
- Dropped:
  - CHARSET, LANGUAGE, ALTID, PID, `VALUE=date` and N's SORT-AS on mapped properties;
  - `TYPE=pref` on PHOTO;
  - `X-APPLE-OMIT-YEAR` itself (it removes the year it names);
  - `x-userid`, `x-bundleidentifiers` and extra TYPE values on `X-SOCIALPROFILE`;
  - `TYPE=pref` on mapped `X-ABDATE` and `X-ABRELATEDNAMES`;
  - any line with `DERIVED=TRUE`;
  - BEGIN, END and VERSION.
- Mapped properties lose their item group; the writer numbers its own.
- Photos: inline `ENCODING=b` data becomes a `data:` URI, its type from TYPE or sniffed. Apple's `X-ABCROP-RECTANGLE` is kept in the Media's `vCardParams` (RFC 9555 §3.3.2) and written back on PHOTO in both versions, so Contacts on another device shows the same crop.
- Code: `packages/vcard/src/read.ts`, `packages/vcard/src/mappings.ts`, `packages/vcard/src/apple.ts`.

### V4. Reading a PUT

- Cubby: `cardOf` refuses each of these with 403 `valid-address-data`:
  - more than 2,000 content lines;
  - a line that is no content line;
  - a JSPROP without a JSPTR, not JSON or not fitting the Card;
  - any `__proto__`, `constructor` or `prototype` key.
- `cardOf` does not check BEGIN and END: two vCards in one body read as one Card, the second's properties in `vCardProps`. A body without VERSION is read.
- Code: `packages/vcard/src/read.ts` (`cardOf`).

# Part 2. How CardDAV is verified

No maintained CardDAV suite exists (ADR 0061, Verification). CardDAV is checked by:

- `packages/worker/test/workerd/carddav.test.ts`: workerd transcripts of what Apple's apps send, through the real Worker, Directory and Account:
  - macOS Contacts' discovery (the well-known redirect, the root, the principal, OPTIONS, the home at Depth 1 with `getctag`, a first sync-collection, a multiget);
  - a PUT at Contacts' own name;
  - an update with If-Match;
  - a delete and the sync that reports it;
  - the me-card and a rename by PROPPATCH;
  - a query;
  - iOS's expand-property;
  - the gate's refusals.
- `packages/worker/test/workerd/dav-rpc.test.ts`: the Account's `dav` RPC beneath the routes.
- `packages/dav/test` and `packages/vcard/test`: the parser, readers, writer and both vCard directions, with property tests.
- The perf budgets: `CardDAV: PROPFIND Depth 1 of a 5k-card book` and `CardDAV: PUT of one card`, beside the RPC's own `dav:` flows.
- `docs/checklists/carddav-apple.md`: macOS Contacts and iOS against a test deployment before a release.
