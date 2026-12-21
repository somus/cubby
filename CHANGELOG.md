# Changelog

All notable changes to Cubby are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).
Before 1.0, a minor version may break compatibility.

## [Unreleased]

## [0.6.1] - 2026-12-21

- An IMAP session that logs in within a minute of its Account's first use now hears changes in IDLE at once. Before,
  the User's Push hub left that Account unregistered for up to 60 s, and a change made over JMAP or by another
  client meanwhile reached the session only with the next change or the client's next NOOP.

## [0.6.0] - 2026-12-13

- MCP has typed tools for calendars and contacts: `list_calendars`, `search_events` (a window with recurrences
  expanded, so each occurrence is listed), `read_event`, `create_event`, `update_event` and `delete_event`, and
  `list_address_books`, `search_contacts`, `read_contact`, `create_contact`, `update_contact` and `delete_contact`.
  The reads need `read`; the writes `calendars:write` or `contacts:write`, and a restricted password is offered them
  only then. Through an occurrence's synthetic id an update or delete touches that occurrence alone. No tool sends
  invitations; that, and creating, renaming or sharing a Calendar or Address book, stay with `jmap_request`. A host
  that lists the tools sees 23, not 11.
- An IMAP login may act as a Shared Account the User holds a Grant on (ADR 0071): AUTHENTICATE PLAIN with the
  Account's label, its oldest Address, as the authzid, the User's own address and app password as the credentials.
  The session then has that Account alone as its Personal namespace, so its Sent, Drafts, Trash and Junk carry their
  special use and a client files there. Rights are the User's Role. Any other authzid, with the right password, is
  `NO [AUTHORIZATIONFAILED]` where it was `BAD`. LOGIN is unchanged, so only clients that can send an authzid (neomutt
  built with Cyrus or GNU SASL, run in the mutt checklist) can use it; such a client must keep no Sent copy of its
  own, as the server files one. The `imapSession` log line now carries the User's id and the session's Account id.
- An app password scoped to exactly one Shared Account logs in to IMAP acting as it (ADR 0072), by LOGIN or by PLAIN
  without an authzid, so Thunderbird, Apple Mail, iOS Mail and aerc can use a team mailbox as an account of its own:
  the username is the User's own address, the password one made for that Account alone. Such a password was refused
  at login before. A scope of several Accounts without the Personal Account is still refused, now with `This app
  password reaches neither the Personal Account nor exactly one Shared Account`.
- `bun run deploy` no longer fails its test step on a host whose umask is 0002, as Ubuntu's default for a user with
  their own group is: three CLI tests wrote a group-writable `profiles.json`, which the CLI rightly refused.

## [0.5.0] - 2026-12-11

- A message sent over SMTP submission or `POST /submit` as a Shared Account's Identity is filed in that Account's
  Sent Mailbox, read for every member, when the server answers 250, so a team's replies sent from IMAP clients are in
  the shared Sent (ADR 0068). The copy is the message as sent, Bcc removed, and stays if delivery fails afterwards,
  beside its DSN. The client still keeps its own copy wherever it is set up; keep it in your own Sent, not the shared
  one, or the shared Sent holds it twice. Personal Accounts, and another User's reached by a Grant, are unchanged:
  the server files no copy there.
- Grants are a JMAP type of their own (ADR 0069): with the capability `urn:cubby:ext:grants`, Grant/get and
  Grant/changes list who holds a Role in an Account, for every member, and Grant/set lets an admin of the Account (or
  the Operator) give, change and take away Roles with the same rules, audit and push as `/admin/grants`. A restricted
  app password needs `manage` to write. A sharee sees no Grants.
- MCP offers `list_grants` and `set_grant`, which list and set an Account's Grants; `set_grant` is offered only to a
  password that may `manage`.
- IMAP GETACL lists Grant holders too, with the letters MYRIGHTS would show each, after the owner and before other
  sharees. SETACL on a Grant holder still writes their Mailbox share, never the Grant.
- An Account's admins add, move and delete its Addresses, as the Operator does (`cubby address create`, `move`,
  `delete`; `POST /admin/addresses`, `POST /admin/addresses/:address/move`, `DELETE /admin/addresses/:address`), on
  the Domains the Operator set up. A move needs an admin of both Accounts, and a Personal Account's Primary Address
  is moved or deleted only by its owner or the Operator. The audit log names the admin; a Shared
  Account's first Address still makes its first Identity. Creating a Shared Account, Domains and Catch-alls stay the
  Operator's (ADR 0070).

## [0.4.1] - 2026-12-10

- MCP's `send_email` tells the agent a send can be cancelled while its `undoStatus` is `pending`, when the Account
  has an undo window, where it said every send was final.
- `cubby object-share list --account-id <id>` lists an Account's Object shares, and `cubby object-share delete
  --account-id <id> --kind <Mailbox|Calendar|AddressBook> --object-id <id> --principal-id <id>` revokes one and tells
  the sharee, through `/admin/object-shares`, for the Operator.
- `cubby account trace get <id> [--date YYYY-MM-DD] [--out <file>]` downloads a UTC day's message trace (today by
  default) as NDJSON, to stdout or into a new file it never replaces.
- The Operator can suspend an Account's sending by hand: `cubby account suspend <id>` (`POST
  /admin/accounts/:id/suspend`) sets `sendingSuspended` with the reason `operator`, audited as `suspend`, and the
  Account refuses new sends and cancels its queued ones as it does after a bounce or complaint trigger. `cubby account
  unsuspend` lifts it.
- IMAP offers PREVIEW (RFC 8970): FETCH PREVIEW, with `(LAZY)` or without, answers the same preview as JMAP's Email
  `preview`, up to 256 characters of the body text, `""` for a message with none, so a client lists messages with
  their first lines without fetching bodies. It reads no body and sets no `\Seen`.
- A Shared Account can send as soon as it has an Address: adding an Address to a Shared Account that has no Identity
  (`cubby address create`, `POST /admin/addresses`, or moving one in) also makes one, that Address named with the
  Account's display name (ADR 0067). A Shared Account first used after its Addresses were added starts with its earliest.
  An admin may rename or delete it; a Shared Account that has any Identity gets none. Personal Accounts are unchanged.
  A Shared Account already used with Addresses and no Identity still needs one made with Identity/set or `cubby identity
  create`.

## [0.4.0] - 2026-12-10

- A send-only app password can send over HTTP: `POST /submit` takes one raw message (`Content-Type:
  message/rfc822`) and sends it as SMTP submission does, the recipients from To, Cc and Bcc unless `rcpt` names them,
  and answers `202 {"id": "<queue id>"}` (ADR 0066). Any app password that may send may use it. The rules and the
  refusals are SMTP's, as 400, 403, 413, 429 or 503 with SMTP's text; every other HTTP route still refuses a send-only
  password.
- SMTP submission refuses MAIL from a read-only app password with `550 5.7.1 This app password may not send mail`,
  for any address, as it does one restricted without `mail:send`. It answered `Not authorised to send as this
  address`, which a mail client shows as a wrong address, not a password that cannot send.
- A Grant holder on a Shared Account is subscribed to every Calendar of it by default, those made later included, as
  to its Mailboxes, so a client that shows subscribed Calendars only shows a team Calendar without each User
  subscribing by hand. An unsubscribe still holds. A Grant holder on another User's Personal Account still starts
  unsubscribed, and a sharee is still subscribed only to what is shared with them. Being subscribed sends no alert and
  adds no busy time.
- An Address book's `isSubscribed` is each User's own, as a Mailbox's and a Calendar's: one Grant holder
  unsubscribing a Shared Account's book unsubscribed it for every Grant holder. On upgrade, a Grant holder on a Shared
  Account sees every book subscribed until they unsubscribe, so a book someone had unsubscribed for everyone shows
  subscribed again. A Grant holder on another User's Personal Account, who saw the owner's value, sees its books
  unsubscribed until they subscribe. The owner and sharees keep what they had. CardDAV still lists every book.

## [0.3.0] - 2026-12-08

- An app password may be send-only: `cubby app-password create <label> --allow mail:send`, or `allow:
  ["mail:send"]` on `POST /admin/app-passwords` and `POST /account/app-passwords`, the one Permission list without
  `read` (ADR 0065). It sends over SMTP submission as any address its User may send as, `--account` limiting it as
  for any password, and nothing else: IMAP answers its login `NO [AUTHORIZATIONFAILED] This app password may only
  send mail`, which is no failed login, and JMAP, uploads, downloads, push, CalDAV and CardDAV answer 403 with that
  message; the admin API still refuses it as any scoped password. `cubby mcp` with one exits at start with the
  message. Any other list without `read` is still refused (`allow must include read, unless it is mail:send alone`).
- For builders: the admin API's uneven answers are evened out. Every error is `{code, message}`, with `details` only
  when there is something in it; the Worker's edge sent `details: null`, on every route it refuses, JMAP's and DAV's
  401 included. A method a route does not take is 405 `invalidMethod` everywhere, where a resource route answered 400.
  `DELETE /admin/domains/:id` removes a Domain as `POST /admin/domains/:id/remove` does, where it answered 405.
  Undeleting an Account that is not deleted is 409 `accountNotDeleted`, not `accountDisabled`. `GET /admin/audit`
  refuses a `since` or `until` that is not integer epoch milliseconds with 400, where it answered an empty list.
  `DELETE /admin/shares/:id` with an unknown id is 404 `notFound` and writes no audit row, and `GET /admin/shares/:id`
  without `accountId` is 400 `invalidArguments`. `POST /admin/domains/:id/catch-all` no longer needs the Cloudflare
  credentials, and `accountId` is required in its body, `null` to clear (an absent one cleared the catch-all).
  `POST /admin/grants` answers 200 when it changed an existing Grant's Role and 201 only when it created one.
  `import/start` checks the Import's fields, port, host and provider before it reaches the Account, so a refused start
  no longer creates the object of an Account never used, and a refusal for its properties has a one-line message
  naming them (`Invalid import: host, username`).

## [0.2.0] - 2026-12-07

- An app password may be created restricted to named Permissions (`cubby app-password create <label> --allow
  read,mail:organise`, or `allow` on `POST /admin/app-passwords`): `read`, `mail:organise`, `mail:compose`,
  `mail:destroy`, `mail:send`, `contacts:write`, `calendars:write` and `manage`, `read` always among them and
  `--read-only` not with them (ADR 0065). It holds only what both its User's rights and its Permissions allow, and
  every route enforces them. JMAP answers a call that needs a Permission the password lacks `forbidden`, and each
  create, update or destroy of a `/set` that does a SetError `forbidden` while the rest proceeds; uploads are 403
  without `mail:compose`, `contacts:write` or `calendars:write`. IMAP shows and enforces them as RFC 4314 rights
  (`NO [NOPERM]` past them), MOVE within an Account needing only `mail:organise`; SMTP submission sends only with
  `mail:send`. CalDAV and CardDAV writes need `calendars:write` or `contacts:write` (403 `DAV:need-privileges`,
  with `current-user-privilege-set` to match), and a CalDAV write that schedules without `mail:send` is stored with
  each recipient's SCHEDULE-STATUS `5.3` and sends nothing. The JMAP Session names the Permissions in each Account's
  `urn:cubby:ext` as `appPassword.allow`, and `app-password list` shows `allow`. A full mail client editing drafts
  over IMAP needs `mail:destroy` as well; restricted passwords suit agents and single-purpose clients.
- `cubby mcp` reads the Session when it starts and offers a restricted app password only the tools its Permissions
  cover: `update_emails` needs `mail:organise`, `upload_blob` one of the upload Permissions, and `send_email`
  `mail:compose`, `mail:send` and `mail:organise`; `session` and `jmap_request` are always offered. Tool names are
  unchanged, but which are offered now depends on the credential, and that is part of the contract
  (`docs/mcp.md`, "What each tool needs", which also documents `forbidden`). An unrestricted or read-only password
  gets every tool, as before. `examples/mcp-inbox-agent` applies with `--allow read,mail:organise`.
- Directory migration v7 adds the app password's `allow` column. A Directory dump taken before it cannot be restored
  into this build.
- For builders: `docs/admin-api.md` describes the admin HTTP API (`/admin/*`, `/account/*`): every route, who may
  call it and with which credential, its body and query fields, its answers and errors, idempotency and what is
  delayed or destructive, with a worked example run against a local deployment. It is documented, not promised:
  the admin API stays outside the contract (`docs/building.md` section 8). A test fails when the route list or a
  table's required fields stop matching what the Worker answers.
- A read-only app password is shown only the read rights on a Mailbox, as a password restricted to `read` is: IMAP's
  MYRIGHTS answers `lr` and JMAP's `myRights` leave `maySetSeen` false, where both offered a `\Seen` it is refused.
- SMTP submission refuses MAIL from an app password without `mail:send` with `550 5.7.1 This app password may not
  send mail`, for any address, where it answered `Not authorised to send as this address`, which blamed the address.

## [0.1.1] - 2026-12-06

- For builders: `docs/mcp.md` documents every MCP tool's inputs, results, errors and the app password it needs, and
  a test fails when it stops matching the server; `examples/jmap-inbox` is a first JMAP task with `fetch` alone.
  `docs/building.md` says how to run a local deployment to build against. `examples/mcp-inbox-agent` is an inbox
  triage agent for any MCP host: its instructions, an `mcpServers` entry, and the least-privilege credential to run
  it with, a dry run first.
- The MCP server's result shapes and error codes join its tool names and input schemas in the contract
  (`docs/mcp.md`, `docs/building.md` section 8); the text of an error message stays outside it. Each tool's result
  fields are a table in `docs/mcp.md`, and its test now also runs every tool against a fake deployment and fails when
  a result field, its type or a problem code stops matching the doc. What a host receives is unchanged.
- A JMAP method error that carries no description names the method that was refused, through MCP and the CLI
  alike: `accountReadOnly: Email/set was refused, and the server gave no description` where it read
  `accountReadOnly: error failed`.
- `cubby doctor` reports a queue that no Worker consumes, and a consumer that dead-letters into a queue other than
  the environment's own. Both come from a Wrangler config whose queue names differ from the environment's, as the
  Deploy to Cloudflare button's form leaves it when a queue is renamed there.
- Under Workers Builds the root `deploy` script lets Wrangler write straight to the build log.
- A Grant holder on a Shared Account is subscribed to every Mailbox of it by default, those made later included, so
  an IMAP client that lists subscribed folders only, such as Thunderbird, shows a Shared Account's folders without a
  visit to its Subscribe dialog. An unsubscribe still holds. A Grant holder on another User's Personal Account still
  starts unsubscribed, and a sharee is still subscribed only to what is shared with them.

## [0.1.0] - 2026-12-04

The first public release, in alpha: a self-hosted, multi-user, multi-domain mail server that one Operator deploys
into their own Cloudflare account. Each Account's mail state is one Durable Object, sized for about 250k Emails; raw
messages live in R2; mail arrives through Email Routing and leaves through Email Sending.

### Added

- JMAP: Core, Mail, Submission, MDN, VacationResponse, Sieve, Quotas, Blob, Contacts, Calendars, Principals, push
  and Email Delivery Push. Departures from the RFCs are listed in `docs/jmap-conformance.md`.
- IMAP4rev1 and IMAP4rev2, and SMTP submission, served from the same store. Public clients reach them on ports 993
  and 465 through the TLS relay (`packages/relay`), which `cubby relay deploy` puts on any SSH host running Docker
  Compose. Departures: `docs/imap-conformance.md` and `docs/smtp-conformance.md`.
- CardDAV and CalDAV for each User's Personal Account: its own Address books and Calendars under `/dav/`, with
  RFC 6638 scheduling for CalDAV writes. Departures: `docs/carddav-conformance.md` and `docs/caldav-conformance.md`.
- Spam scoring of inbound mail that files to Junk, trained only by User actions.
- The `cubby` CLI for the Operator: setup, Domains, Users, Accounts, app passwords, Grants, doctor, deploy and
  rollback, Directory restore and switch, and Account moves.
- Import and export: `push-mbox`, `push-maildir` and `import-contacts` from local files, a pull import from another
  provider (`account import start`), and `account export`, contacts included.
- `cubby mcp`, a local MCP server that lets an agent reach Cubby over JMAP with a scoped app password.
- Release artifacts: `cubby` binaries for macOS and Linux (arm64 and x64), the relay as `relay.js` with its
  `compose.yaml`, and `SHA256SUMS`.

[0.6.1]: https://github.com/somus/cubby/releases/tag/v0.6.1
[0.6.0]: https://github.com/somus/cubby/releases/tag/v0.6.0
[0.5.0]: https://github.com/somus/cubby/releases/tag/v0.5.0
[0.4.1]: https://github.com/somus/cubby/releases/tag/v0.4.1
[0.4.0]: https://github.com/somus/cubby/releases/tag/v0.4.0
[0.3.0]: https://github.com/somus/cubby/releases/tag/v0.3.0
[0.2.0]: https://github.com/somus/cubby/releases/tag/v0.2.0
[0.1.1]: https://github.com/somus/cubby/releases/tag/v0.1.1
[0.1.0]: https://github.com/somus/cubby/releases/tag/v0.1.0
