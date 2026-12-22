# An app password may be restricted to named Permissions

Status: Accepted (decided 2026-12-07), amended by ADR 0066

Decided 2026-12-07 by the owner. Amends [ADR 0056](0056-app-passwords-carry-a-fixed-scope.md): its two dimensions
become three. Its read-only decision is unchanged.

## Context

ADR 0056 lets an app password be read only, or reach only some Accounts. Anything between read only and every right of
its User still needs an Agent with its own Grants. A Role cannot express anything in that range:

- A Role is per User and Account, so it cannot narrow a person's own password on their Personal Account.
- Roles are a total order compared by literal at some 40 sites, while what an agent should hold is not ordered (send
  without destroy, destroy without send).

The MCP inbox example (`examples/mcp-inbox-agent/README.md`) states the gap: an agent that files mail holds a member's
rights, send and destroy included, and only its instructions keep it off them.

The design was reviewed against the code on 2026-12-07. What it found, numbered as the review numbered it:

- **F2.** HTTP upload and download build their Account context by hand, not through `accountContext`, so a scope
  dimension that is not a Role downgrade does not reach them.
- **F5.** The Push hub parses the context HTTP forwards with a zod object that names the scope's fields. A field the
  zod object does not name is stripped, so WebSocket JMAP would run with less of the scope than the edge holds.
- **F6.** The admin API refuses a caller whose `scope` is present; a new dimension must make the scope present.
- **F8.** Sending is reachable without EmailSubmission or SMTP: a CalDAV write or `CalendarEvent/set` with
  `sendSchedulingMessages` (ADR 0063), `VacationResponse/set`, Sieve's redirect, `MDN/send`, and a Share link.
- **F9.** `onSuccessUpdateEmail` and `onSuccessDestroyEmail` are applied by `EmailSubmission/set` through the store,
  never through the `Email/set` handler.
- **F10.** Trash is a delayed destroy: the `autoEmpty` job destroys it after `trashRetentionDays` (30 by default).

Three designs were weighed:

- **New Grant Roles** (a "triager" between reader and member) cannot narrow a person's own password and cost a User
  and a Grant per agent.
- **An allow-list of JMAP methods** cannot split `Email/set` and means nothing on IMAP, SMTP or DAV. It asks the
  Operator to know about 110 method names and goes stale with each release. Its good property, a server-owned table
  that denies what it does not list, survives in the chosen design.
- **A fixed set of named Permissions** was chosen.

## Decision

### A third dimension, `allow`, fixed at creation

An app password may name the only Permissions it holds: `read`, `mail:organise`, `mail:compose`, `mail:destroy`,
`mail:send`, `contacts:write`, `calendars:write` and `manage`. `allow` null is today's password.

`allow` is a column of `app_passwords` (Directory migration v7, `allowJson`, NULL or a sorted JSON array). As with ADR
0056, there is no edit. The field, the admin API body member and the CLI flag are all `allow`. The domain term is
Permission, since "capability" names a JMAP capability URI throughout the code.

### `read` is required, except in `mail:send` alone

Decided 2026-12-07 by the owner, amending v1, which deferred a send-only password.

A list without `read` is refused at creation (`invalidArguments`), as are an empty list, an unknown name and `allow`
together with `readOnly: true`. `["mail:send"]` is the one list without `read`.

A send-only password reaches SMTP submission and nothing else:

- It sends as any address its User may send as, by the Role and `accountIds` rules every password follows.
- Every other route refuses it at login with `This app password may only send mail`. That refusal is IMAP
  `NO [AUTHORIZATIONFAILED]`, which is no failed login, and 403 on JMAP, upload, download, push and DAV.
- The Account and the Push hub refuse it again on any entry but SMTP.

Other lists without `read` stay refused:

- Organising, composing or destroying is a write to mail the credential could not see.
- Sending over JMAP needs `mail:compose` and answers with state (the Session, a Submission's status), so a JMAP
  send-only password is left for later.

Amended 2026-12-08 (owner's choice, [ADR 0066](0066-a-send-only-password-may-submit-a-raw-message-over-http.md)): a
send-only password also reaches `POST /submit`, a raw message over SMTP submission's path. The edge and the Account
admit `POST /submit` (`via: "httpSubmit"`). EmailSubmission/set was not chosen, as it sends any stored Email
by id.

### It only takes rights away

The effective right is the intersection of:

- the Role and Object shares of the User on an Account in scope (ADR 0031, read live)
- the ceiling of the Permissions
- read only, when `readOnly`.

A reader Grant with `mail:destroy` destroys nothing. A Mailbox share's `w` is kept only with `mail:organise`. An
Account outside `accountIds` stays unreachable.

As letters (RFC 4314):

| Permission | Letters |
| --- | --- |
| `read` | `l r 0` |
| `mail:organise` | `s w i` |
| `mail:compose` | `i` |
| `mail:destroy` | `t e` |
| `mail:send` | `p` |
| `manage` | `k x a` |

Two splits letters cannot express are checked beside the letters:

- creating a new Email against adding an existing one (both `i`)
- taking an Email out of one Mailbox while it stays in another against destroying it (both `t e`).

### Fail closed

A stored name the build does not know grants nothing; a stored value it cannot read grants none. The scope is present
whenever `allow` is set, so a restricted password is refused the admin API (F6).

### A server-owned table says what each operation needs

Every JMAP method carries its needs at registration (`MethodDefinition.needs`), so an unclassified method does not
compile. The edge's Principal methods and the Push hub's are classified beside the JMAP methods, and the table is
pinned by a test. A method not in the table is refused for every restricted password. In short:

- Reads, and `PushSubscription/get` and `/set` (the credential's own configuration, as ADR 0056 decided): `read`.
- `Email/set`: create `mail:compose`, update `mail:organise`, destroy `mail:destroy`, checked per object, so one call
  may partly succeed. A move to Trash is an update and needs `mail:organise`.
- `Email/import`, `Email/copy`: `mail:compose`, and `mail:destroy` with `onSuccessDestroyOriginal`.
- `EmailSubmission/set`: create and update `mail:send`, destroy `mail:destroy`; `onSuccessUpdateEmail` also needs
  `mail:organise` and `onSuccessDestroyEmail` `mail:destroy`, checked before anything is sent (F9).
- `MDN/send`: `mail:send`. `SieveScript/set` and `VacationResponse/set`: `manage` and `mail:send`, as both send as the
  User with no further call (F8).
- `Mailbox/set`: `isSubscribed` alone `mail:organise`; create, rename, move, `sortOrder`, `shareWith` and destroy
  `manage`, and `mail:destroy` too when `onDestroyRemoveEmails` empties a Mailbox.
- `Identity/set`, `Share/set`, `Share/uploadUrl`, `Import/set`, `Principal/set`: `manage`.
- `Blob/upload`, `Blob/copy` and HTTP upload: one of `mail:compose`, `contacts:write`, `calendars:write`.
- Contacts' writes `contacts:write`, Calendars' `calendars:write`; a `shareWith` change also `manage`, and
  `sendSchedulingMessages` (or a CalDAV write that schedules) also `mail:send`.
- `ShareNotification/set`, a dismissal: `mail:organise`.

### Each protocol keeps its refusal

This holds for each protocol once its route enforces the set.

- JMAP answers a call outside the set `forbidden` (RFC 8620 §3.6.2), and one object of a `/set` a SetError
  `forbidden`. Over JMAP, `accountReadOnly` stays the answer when the set allows no write in that Account.
- IMAP answers `NO [NOPERM]`.
- SMTP answers `550 5.7.1` at MAIL.
- DAV answers 403 with `DAV:need-privileges`.
- Upload answers 403.

### IMAP MOVE within an Account needs only `mail:organise`

This rule is a recorded deviation: with organise and not destroy, MYRIGHTS shows no `t e` and PERMANENTFLAGS no
`\Deleted`, yet MOVE works. MOVE works for parity with JMAP, where a move is an update. The strict reading would leave
an organise-only password unable to archive over IMAP.

A client that reads MYRIGHTS before it offers Move may hide it (not tested against any client).

COPY or MOVE into another Account needs `mail:compose`, and MOVE out of one `mail:destroy` too. APPEND needs
`mail:compose`; EXPUNGE `mail:destroy`.

### The Session says what the password holds

Each Account's `urn:cubby:ext` gains `appPassword: { allow }`, absent for an unrestricted credential. `appPassword` is
the one place the compose and destroy split shows, since `myRights` cannot express it.

When the set allows no write in the Account, `isReadOnly` is true. `myRights` and `accountCapabilities` follow the
ceiling.

### The routes opened in stages, and a restricted password never held more than its label says

Each change opened one route to its Permissions: JMAP mail, then IMAP and SMTP, then the contacts and calendars
methods and DAV. The MCP tool list follows.

Until a route enforced the Permissions, it took a restricted password as read only, as ADR 0056's read only. Meanwhile
the Session and the listings showed the stored `allow`. The stopgaps for this were:

- `writesNothing` in `@cubby/directory`
- `readerUntilOpen` in the Worker's auth, which made every Role a reader's for DAV
- the contacts and calendars methods, which were `forbidden` to every restricted password.

Every route now enforces the Permissions, and those stopgaps are gone.

**JMAP mail.** The edge and the Account judge each call by the table, and each object of a `/set`, with the password's
real Roles. ADR 0056's read only holds for `readOnly` alone.

**IMAP and SMTP.** The Account cuts the letters it holds and shows (the Role's, and each Mailbox share's) to the
ceiling, so LIST, MYRIGHTS, SELECT and PERMANENTFLAGS follow. A table over the IMAP ops (`OP_NEEDS`) names what letters
cannot:

- APPEND and a copy into another Account: `mail:compose`
- COPY and MOVE within one Account: `mail:organise`
- SUBSCRIBE: `mail:organise`
- EXPUNGE: `mail:destroy`
- Mailbox writes: `manage`.

The session and the Account both refuse by `OP_NEEDS`. A MOVE within an Account lifts the ceiling by the source's
`t e`, as the Role or share holds them, for that op alone. An APPEND likewise lifts it by `s w` on its target, so its
flags are written with it. DELETE of a Mailbox holding Emails needs `mail:destroy`. SMTP's MAIL needs `mail:send`, in
the session and again in the Account.

**CalDAV and CardDAV, with the contacts and calendars methods.** A table over the DAV ops (`DAV_OP_NEEDS`) names what
each needs:

- a read: `read`
- a write of a card, a book or the me-card: `contacts:write`
- a write of an event or a Calendar: `calendars:write`.

The edge refuses by method and resource and the Account by op, both answering 403 with `DAV:need-privileges`.
`current-user-privilege-set` shows a write only with its Permission, and the Outbox's `schedule-send` only with
`mail:send` too.

A CalDAV write that schedules without `mail:send` is stored, and each recipient gets `scheduleStatus` `5.3`. That is
the rule for one that cannot be sent to (ADR 0063); nothing is sent. Over JMAP, `sendSchedulingMessages: true` without
`mail:send` refuses the call instead, since the client asked for the send.

An Address book's or a Calendar's letters, the Role's and each share's, are cut to the ceiling of the Permissions
(`ceilingOf`). In `ceilingOf`:

- `read`: `l r`, and a Calendar's `0`
- the type's write Permission: `w i t e x`, and a Calendar's `1 2 3`
- `manage`: `a`.

With the letters cut, `myRights` follow, a share keeps its write only with the matching Permission, and a reader's
Grant gains nothing. A Calendar's own values and a notification's dismissal, which a reader may make, need
`calendars:write`. The Session offers `mayCreateAddressBook` only with `contacts:write` and `mayCreateCalendar` only
with `calendars:write`.

**Mailboxes.** A Mailbox's `myRights` follow the ceiling, so an organise-only password shows no `mayRemoveItems`.
Taking an Email out of one Mailbox while it stays in another is an update. That update still needs only
`mail:organise`, over JMAP as over IMAP MOVE, on the User's own Mailboxes and on a share alike.

### Spam training is left as it is

`$junk` and moves to Junk by a restricted password train the Account's Bayes model (ADR 0019) as the User's own do. So
an agent fed crafted mail could poison the model. Stopping that means marking the Change's origin as a sharee's is
marked; it is not in v1.

## Consequences

- A person can give an MCP agent their own mail to file but not send, or send but not destroy, without an Agent; every
  route enforces the Permissions.
- An injected agent with `mail:organise` can move mail to Trash, which the `autoEmpty` job destroys after
  `trashRetentionDays` (F10): the person has that long to notice. Treating Trash as destroy would cost a Mailbox-role
  lookup on the `Email/set` path and break how every client deletes.
- `send_email` through MCP needs `read`, `mail:compose`, `mail:send` and `mail:organise`: it creates a draft, submits
  it and moves it with `onSuccessUpdateEmail`, and an implicit effect needs what the explicit call would.
- Drafts edited over IMAP are appended anew and the old one expunged, which needs `mail:destroy`; restricted passwords
  suit agents and single-purpose clients rather than a full mail client.
- Directory migration v7 adds one column, a schema change alone: 4 statements and 111 rows read at 10,000 app
  passwords in the Directory bench, recorded in `packages/worker/bench-baseline.json`. A Directory dump from before v7
  cannot be restored into this build, as for every Directory migration.
- Every check runs on data the call already holds; an Account does no extra SQL for it.
- Upload and download still build their context by hand (F2), and carry `allow` on it themselves: an upload needs one
  of the blob-writing Permissions, a download `read`. A new scope dimension must be added there as well as to
  `accountContext`.
- A refusal names the missing Permission in its description only; a machine-readable field on the error is not in v1.
