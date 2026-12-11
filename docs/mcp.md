# MCP tools

The tools `cubby mcp` serves, as a contract for agent authors and builders: each tool's inputs, output, errors, the
app password it needs and what it cannot do. It describes the code of 0.5.0 as read, run against `wrangler dev` on
2026-12-05 and, for the tools a restricted app password is offered, against a test deployment on 2026-12-07; the
calendar and contact tools, which come after 0.5.0, were run against `wrangler dev` by the cubby-mcp conformance
suite on 2026-12-11.
`packages/cli/test/mcp-doc.test.ts` reads this file and fails when the tool list, an input field, its type, whether
it is required, its limits, a tool's annotations, a result field or its type, or the error codes stop matching what
the server registers and returns, or a tool's Permissions stop matching the tools a restricted app password is
offered.

How to create the app password, start the server and add it to an MCP host is in
[building.md section 5](building.md#5-agents-through-mcp) and [packages/cli/README.md](../packages/cli/README.md)
("MCP server for agents"). Why it is a local server over JMAP is
[ADR 0055](adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md).

## What you can depend on

Cubby is alpha. [building.md section 8](building.md#8-stability) puts the MCP server's tool names, input schemas,
result shapes and error codes inside the contract, with which tools a credential is offered: a change to them is
recorded in [CHANGELOG.md](../CHANGELOG.md), and before 1.0 a minor version may still make one. Below, that is the
tool headings, the Permissions column of [What each tool needs](#what-each-tool-needs), the inputs and Returns tables,
the cut form of a result too large to return ([Results](#results)), and the forms and codes of an error
([Errors](#errors)). A new result field is a change like any other, but ignore fields you do not know, so that adding
one does not break your parser.

The text of an error message is not in the contract: match on the code before the colon, not on the words after it.
The annotations table is checked against the server by the same test, but building.md does not list annotations in
the contract.

Expect these to change, from the [roadmap](../README.md#roadmap):

- Typed tools are planned in place of the raw `jmap_request` tool for what it alone reaches today: Sieve, vacation,
  Object shares, drafts and destroys of mail, and Calendars and Address books themselves. Code that sends raw JMAP
  through it is the most likely to need changes; prefer a typed tool where one exists.
- An undo for a send through MCP, and a remote MCP endpoint, are planned. Today the server runs only on stdio, on the
  agent's host.
- The MCP server is planned to work against any JMAP server, using Cubby's extensions where a server offers them.

## The server

- **Transport**: stdio only. The host starts `cubby mcp` with one credential (`CUBBY_URL` and `CUBBY_TOKEN`, or
  `--profile <name>`); every tool acts as that credential. `CUBBY_URL` is an origin with no path: `https:`, or
  `http:` on a loopback host.
- **Identity**: the server reports its name as `cubby` and its version as Cubby's release (`0.5.0`). It offers tools
  only: no resources and no prompts.
- **Requests**: every tool speaks JMAP to the deployment as a Bearer token. Each HTTP attempt waits 30 s for an answer
  (`cubby mcp --timeout <seconds>` changes it); a 429 or 503 is retried after its `Retry-After` (at most 120 s), up
  to six attempts in all.
- **The Session**: read when the server starts, to choose the tools it offers, and kept until an API response names
  another `sessionState`, so a new Grant or share shows without a restart. A start read that failed is tried again at
  the first tool call that needs the Session.
- **`accountId`**: every tool but `session` and `jmap_request` takes it, and it defaults to the Session's primary
  mail Account (`primaryAccounts["urn:ietf:params:jmap:mail"]`), normally the User's Personal Account. `session`
  lists the others.
- **Inputs**: checked against the schemas below before the tool runs. A field the schema does not name is ignored.

## Results

A successful result is one text content item holding JSON, except `download_blob`, which returns two content items.
Each tool's Returns table gives the fields of that JSON. No tool declares an output schema or returns
`structuredContent`: the text item is the only copy of the result.

Every result is bounded in UTF-8 bytes so it cannot flood the agent's context: 40,000 by default, up to 200,000 where
a tool takes `maxBytes`. `list_mailboxes`, `search_emails`, `read_email`, `list_calendars`, `search_events`,
`list_address_books` and `search_contacts` leave out whole entries until their JSON fits and say so in a `note`, so
their JSON is always valid and always has the shape in their Returns table.

Every other tool cuts the text at its limit instead, which only `session`, `jmap_request`, `read_event` and
`read_contact` come near; the last three take `maxBytes`. A cut result
is the start of the JSON followed by a line `[truncated: the result has <n> bytes and the limit is <m>; ...]`. It is
not valid JSON and it is not marked `isError`. That cut form is part of the contract as it stands: a tool's Returns
table describes its result only when the text parses as JSON. Parse the text; when it does not parse, look for the
`[truncated:` line and ask for less (fewer calls, ids or properties, a page with `position`, or a larger `maxBytes`).

## Errors

Every error is a tool result with `isError: true`, never a protocol error or a crash. There are three forms:

1. **Invalid input**, from the MCP SDK before the tool runs: the text starts `MCP error -32602: Input validation
   error:` and names the field, for example `Too big: expected number to be <=100 at limit`.
2. **A problem**: the text is `<code>: <message>`. The codes are in the contract; the message is not. The codes:

   | Code | When |
   |---|---|
   | `invalidArguments` | The tool's own checks: an `update_emails` patch that contradicts itself or is empty, a sender that names no Identity, content that is not base64, a blob path step of `.` or `..`, no primary mail Account in the Session, an Account with neither Drafts nor Sent |
   | `notFound` | The Email, event, contact, blob or `replyToEmailId` does not exist in the Account, or has no Message-ID to reply to; `set_grant` with role `none` names a Principal holding no Grant |
   | `accountNotFound` | `download_blob` or `upload_blob` named an Account outside the Session; from the server, any tool's Account is outside the credential's reach |
   | `tooLarge` | A binary blob over 144,000 bytes, or a typed result that would not fit even with no entries |
   | `timeout`, `networkError` | No answer within the timeout, or the deployment could not be reached |
   | `invalidResponse` | The server's answer lacked what the tool reads |
   | `httpError` | An HTTP failure whose body names no problem type, such as a wrong app password (401, `Missing or invalid credential`) |
   | `forbidden` | The server refused the call, the create or the upload: the app password's Permissions do not cover it ([What each tool needs](#what-each-tool-needs)), or an upload the Role does not allow (403) |
   | any other | The server's own: a JMAP method error type (`accountReadOnly`, `unsupportedFilter`, `requestTooLarge`, ...), the SetError type of a refused create, update or destroy (`invalidProperties`, `notFound`, ...), or the problem type of an HTTP failure (`urn:ietf:params:jmap:error:unknownCapability` for a `using` the Session lacks). The conformance documents define them. |

   When the server gives no description, the message names the method the tool called (`accountReadOnly: Email/set
   was refused, and the server gave no description`); the code is what to read.
3. **A partial result** from `jmap_request` and `update_emails`: the usual JSON, marked `isError: true` because some
   part of it failed. The JSON says which.

## Annotations

The MCP tool annotations each tool declares. A client that asks before a destructive tool runs asks before
`jmap_request`, `send_email`, `set_grant` and the update and delete tools of events and contacts. A hint left unset (`-`) takes MCP's default: `readOnlyHint` false,
`destructiveHint` true, `idempotentHint` false, `openWorldHint` true.

| Tool | readOnlyHint | destructiveHint | idempotentHint | openWorldHint |
|---|---|---|---|---|
| `session` | true | - | - | false |
| `jmap_request` | - | true | - | true |
| `list_mailboxes` | true | - | - | false |
| `search_emails` | true | - | - | false |
| `read_email` | true | - | - | false |
| `download_blob` | true | - | - | false |
| `upload_blob` | false | false | - | false |
| `send_email` | - | true | false | true |
| `update_emails` | - | false | true | false |
| `list_grants` | true | - | - | false |
| `set_grant` | - | true | true | false |
| `list_calendars` | true | - | - | false |
| `search_events` | true | - | - | false |
| `read_event` | true | - | - | false |
| `create_event` | false | false | false | false |
| `update_event` | - | true | true | false |
| `delete_event` | - | true | true | false |
| `list_address_books` | true | - | - | false |
| `search_contacts` | true | - | - | false |
| `read_contact` | true | - | - | false |
| `create_contact` | false | false | false | false |
| `update_contact` | - | true | true | false |
| `delete_contact` | - | true | true | false |

## What each tool needs

The server enforces the app password's scope ([ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md)), its
Permissions ([ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)) and the User's Role on each
Account; the tools add no rule of their own. A password limited with `--account` reaches only those Accounts: any
other is `accountNotFound`.

| Tool | Permissions | Read-only password | Role on the Account |
|---|---|---|---|
| `session` | none | works | any |
| `list_mailboxes`, `search_emails`, `read_email`, `download_blob` | `read` | works | reader or above |
| `update_emails` | `read`, `mail:organise` | refused, `accountReadOnly` | member or admin; a reader may set only its own `$seen` |
| `upload_blob` | one of `mail:compose`, `contacts:write`, `calendars:write` | refused, `forbidden` (HTTP 403) | member or admin |
| `send_email` | `read`, `mail:compose`, `mail:send`, `mail:organise` | refused, `accountReadOnly` | member or admin, and the Account has an Identity to send as |
| `list_grants` | `read` | works | any; a sharee with Object shares alone is refused, `accountNotSupportedByMethod` |
| `set_grant` | `read`, `manage` | refused, `accountReadOnly` | admin, or the Operator with an unrestricted password; anyone else's change is `forbidden` |
| `list_calendars`, `search_events`, `read_event`, `list_address_books`, `search_contacts`, `read_contact` | `read` | works | reader or above, or a sharee of the Calendar or Address book |
| `create_event`, `update_event`, `delete_event` | `read`, `calendars:write` | refused, `accountReadOnly` | member or admin, or a sharee with `mayWrite` on the Calendar (`mayDelete` to delete) |
| `create_contact`, `update_contact`, `delete_contact` | `read`, `contacts:write` | refused, `accountReadOnly` | member or admin, or a sharee with `mayWrite` on every Address book of the card |
| `jmap_request` | none | reads work; every other method is `accountReadOnly` | what each method needs |

Permissions is what a password created with `--allow` needs for the tool to work. `send_email` needs four, since it
creates a draft (`mail:compose`), submits it (`mail:send`) and files it in Sent with `onSuccessUpdateEmail`
(`mail:organise`). `jmap_request` needs none of its own: the server judges each method in it by the method's needs
(the table in ADR 0065), so a method the password lacks a Permission for is `forbidden`, as is one object of a `/set`
in its `notCreated`, `notUpdated` or `notDestroyed`.

**Which tools are offered.** `cubby mcp` reads the Session when it starts and offers only the tools whose Permissions
the password holds, read from `appPassword.allow` in `urn:cubby:ext` of the primary mail Account (the same in every
Account the password reaches). An unrestricted password, a read-only one, or a start where the Session could not be
read gets every tool; a Session the server refuses (403) ends the server with that refusal instead. A tool's name never
changes, but whether it is offered depends on the credential, and that is part of the contract: a host or agent should
read the tool list rather than expect all twenty-three. Filtering only keeps a model from being offered a tool that can only
fail; the server's refusal is what enforces the Permissions. The list is fixed for the life of the process, as the
password's Permissions are.

A refusal by Permissions has the code `forbidden`: a typed tool's problem (`forbidden: this app password lacks
mail:send; the message stays a draft, Email <id>` when the Submission is refused), `update_emails`'s `notUpdated` entry
(`{"type": "forbidden", ...}`, marking the result an error), or an `["error", {"type": "forbidden", ...}, ...]`
response in `jmap_request`'s result. A password whose Permissions are `read` alone is refused as a read-only one is,
with `accountReadOnly`. A password holding `mail:send` alone sends over SMTP submission only and is refused the Session,
so `cubby mcp` exits at start with `httpError: This app password may only send mail` (exit code 4) and offers no tool.

**Least privilege.** Give the agent a password with only what its job needs, and let the tool list follow:

- Read and summarise: `cubby app-password create agent --user-id <id> --allow read` offers `session`, `jmap_request`,
  `list_grants` and the read tools of mail, calendars and contacts.
- File mail: `--allow read,mail:organise` adds `update_emails`. The password can still move mail to Trash, which
  empties after the retention period (30 days by default).
- Send: `--allow read,mail:compose,mail:send,mail:organise` adds `upload_blob` and `send_email`, and nothing that
  destroys mail.
- Manage who reaches an Account: `--allow read,manage` adds `set_grant`; `list_grants` needs `read` alone.
- Keep a calendar: `--allow read,calendars:write` adds `create_event`, `update_event`, `delete_event` and
  `upload_blob`, and no mail tool that changes anything. Contacts: `--allow read,contacts:write` adds the contact
  tools the same way. Neither sends invitations: that is `sendSchedulingMessages`, which needs `mail:send` too and
  goes through `jmap_request`.

No tool reaches the admin API, and a restricted password is refused it in any case, so whether the password is scoped
makes no difference to what the tools can reach beyond the scope itself. `set_grant` changes Grants through JMAP's
Grant/set, which the server runs as the admin API's Grant routes would, with the same checks and audit
([ADR 0069](adr/0069-grants-are-a-jmap-type-of-their-own.md)).

## Tools

In each inputs table, Type is the JSON Schema type the server declares (`email` is a string in email format), Limits
are the bounds it declares, and a field named `to[].email` is a field of each entry of the `to` array. Defaults are
applied by the tool, not declared in the schema.

In each Returns table, Type is the JSON type of the field; `or null` means it may be null. `emails[].id` is a field of
each entry of the `emails` array, and `accounts{}.name` a field of each value of the `accounts` object, whose keys are
ids. A field whose Meaning starts "When" is left out otherwise. `EmailAddress`, `SetError` and `Invocation` are the
JMAP types of RFC 8621 and RFC 8620, passed on as the server returned them, as is any object with no rows under it
(`coreLimits`).

### `session`

The credential's JMAP Session, summarised. Account ids from here go in every other tool's `accountId`.

No inputs.

| Returns | Type | Meaning |
|---|---|---|
| `username` | string | The credential's User |
| `accounts` | object of object | The Accounts the credential reaches, by Account id |
| `accounts{}.name` | string | |
| `accounts{}.isPersonal` | boolean | |
| `accounts{}.isReadOnly` | boolean | |
| `accounts{}.capabilities` | array of string | The Account's capability URIs |
| `capabilities` | array of string | The Session's capability URIs |
| `primaryAccounts` | object of string | Capability URI to Account id |
| `coreLimits` | object | The `urn:ietf:params:jmap:core` capability: `maxCallsInRequest`, `maxObjectsInGet` and the other limits |

The text is cut at 40,000 bytes.

### `jmap_request`

One raw JMAP request (RFC 8620 §3.3): any method the server supports, which covers what no typed tool does
(Calendars and Address books themselves, invitations, free/busy, Sieve, vacation, Principals, sharing, Mailbox
changes, Email destroys, `Email/changes`, cancelling a send).

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `methodCalls` | array of [string, object, string] | yes | not empty | Invocations as `[name, arguments, callId]`; back-references (`#ids`) work across them |
| `using` | array of string | no | | Capability URIs; default every capability in the Session |
| `maxBytes` | integer | no | 1,000 to 200,000 | The most bytes of response JSON returned; default 40,000 |

| Returns | Type | Meaning |
|---|---|---|
| `methodResponses` | array of Invocation | `[name, arguments, callId]` for each response, exactly as the server answered |

The server's `sessionState` and `createdIds` are left out, and the text is cut at `maxBytes`. The result is marked
`isError` when any response is an `["error", ...]` invocation; a SetError inside a `/set` response (`notCreated`,
`notUpdated`, `notDestroyed`) does not mark it. An HTTP-level failure, such as a `using` naming a capability the
Session lacks, is a problem (`<code>: <message>`).

It sends whatever it is given as the credential. With a member or admin Role and a password that is neither read only
nor restricted by `--allow`, that includes `Email/set` destroys (up to 500 a call, [jmap-conformance.md](jmap-conformance.md) E11), Mailbox
destroys and sends. The server's limits apply: 16 method calls a request, 500 objects a `/get` or `/set`
([building.md section 7](building.md#7-limits-you-will-hit)).

### `list_mailboxes`

Every Mailbox of an Account, by Mailbox/get.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `total` | integer | Mailboxes in the Account |
| `accountId` | string | |
| `note` | string | When the Mailboxes pass 40,000 bytes: how many are listed |
| `mailboxes` | array of object | |
| `mailboxes[].id` | string | |
| `mailboxes[].name` | string | |
| `mailboxes[].parentId` | string or null | |
| `mailboxes[].role` | string or null | `inbox`, `archive`, `drafts`, `sent`, `junk`, `trash` or another role |
| `mailboxes[].totalEmails` | integer | As the credential's User sees them |
| `mailboxes[].unreadEmails` | integer | As the credential's User sees them |

When the Mailboxes pass 40,000 bytes it lists the first that fit; read the rest with `jmap_request` (Mailbox/query
with `position`, then Mailbox/get).

### `search_emails`

Email/query, then Email/get of the page's ids by back-reference, in one request.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |
| `filter` | object | no | | A FilterCondition or FilterOperator (RFC 8621 §4.4.1), passed to the server as given; default none |
| `sort` | array of object | no | | Comparators; default `[{"property": "receivedAt", "isAscending": false}]` |
| `sort[].property` | string | yes | | The property to sort by |
| `sort[].isAscending` | boolean | no | | |
| `limit` | integer | no | 1 to 100 | Emails in the page; default 20 |
| `position` | integer | no | at least 0 | Where the page starts; default 0 |
| `collapseThreads` | boolean | no | | One Email per Thread; default false |

| Returns | Type | Meaning |
|---|---|---|
| `total` | integer or null | Emails the query matches (`calculateTotal` is always asked) |
| `position` | integer | Where the page starts |
| `nextPosition` | integer or null | Pass it as `position` for the next page; null on the last |
| `accountId` | string | |
| `note` | string | When the page passes 40,000 bytes: it was cut |
| `emails` | array of object | In Email/query's order |
| `emails[].id` | string | |
| `emails[].threadId` | string | |
| `emails[].mailboxIds` | object of boolean | |
| `emails[].keywords` | object of boolean | |
| `emails[].from` | array of EmailAddress or null | |
| `emails[].to` | array of EmailAddress or null | |
| `emails[].subject` | string or null | |
| `emails[].receivedAt` | string | |
| `emails[].size` | integer | |
| `emails[].hasAttachment` | boolean | |
| `emails[].preview` | string | |

When the page passes 40,000 bytes it returns the Emails that fit, and `nextPosition` follows the last one returned. A
filter or sort the server does not support is its method error (`unsupportedFilter`, `unsupportedSort`).

### `read_email`

One Email with its body as text. It does not mark the Email seen.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `id` | string | yes | not empty | The Email id |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |
| `maxBodyBytes` | integer | no | 100 to 100,000 | The most UTF-8 bytes of body text; default 20,000 |

| Returns | Type | Meaning |
|---|---|---|
| `id` | string | |
| `threadId` | string | |
| `mailboxIds` | object of boolean | |
| `keywords` | object of boolean | |
| `from` | array of EmailAddress or null | |
| `to` | array of EmailAddress or null | |
| `cc` | array of EmailAddress or null | |
| `bcc` | array of EmailAddress or null | |
| `replyTo` | array of EmailAddress or null | |
| `subject` | string or null | |
| `sentAt` | string or null | |
| `receivedAt` | string | |
| `messageId` | array of string or null | |
| `inReplyTo` | array of string or null | |
| `references` | array of string or null | |
| `size` | integer | |
| `body` | string | The text body parts joined with a newline; for an HTML-only message, its HTML |
| `bodyTruncated` | boolean | Whether `body` was cut at `maxBodyBytes` |
| `attachmentCount` | integer | Every attachment, listed or not |
| `attachments` | array of object | At most 50, fewer when they would pass the result's limit |
| `attachments[].partId` | string | |
| `attachments[].blobId` | string | For `download_blob` or `send_email`'s attachments |
| `attachments[].type` | string | |
| `attachments[].charset` | string or null | |
| `attachments[].name` | string or null | |
| `attachments[].size` | integer | |

The result's limit is 40,000 bytes plus twice `maxBodyBytes`, at most 200,000. An unknown id is `notFound`.

### `download_blob`

A blob's content, such as an attachment `read_email` listed. Nothing is written to a local file.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `blobId` | string | yes | 1 to 256 characters; printable ASCII | The blob |
| `type` | string | no | 1 to 256 characters; printable ASCII | Its media type; default `application/octet-stream`, which returns it as binary |
| `name` | string | no | 1 to 256 characters | The file name it is downloaded as; default `blob` |
| `charset` | string | no | 1 to 64 characters | For a text type, the charset to decode it with; default the type's `charset` parameter, else UTF-8 |
| `maxBytes` | integer | no | 1,000 to 200,000 | For a text type, the most bytes of the result; default 40,000 |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

The first content item is JSON:

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `blobId` | string | |
| `type` | string | The server's `Content-Type`, else the `type` asked for |
| `size` | integer or null | Null when the server sent no length |
| `charset` | string | When the type is text: the charset it was decoded with |
| `truncated` | boolean | When the type is text: whether the text was cut |

The second depends on the type:

- `text/*`, `message/*`, `application/json`, `application/xml`, `application/javascript`, `+json` and `+xml`: a text
  item, decoded and cut between characters so both items fit `maxBytes`. An unknown charset decodes as UTF-8.
- PNG, JPEG, GIF and WebP: an image item.
- Anything else: an embedded resource, base64 `blob`, whose `uri` is the download URL.

An image or other binary over 144,000 bytes is `tooLarge`, giving its size; the rest of it is never read. To send an
attachment on, pass its `blobId` to `send_email` instead of downloading it.

### `upload_blob`

Uploads bytes given as base64 and returns a `blobId` for `send_email`'s attachments. It reads no local file.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `content` | string | yes | | The bytes, base64 (RFC 4648, padded); whitespace is ignored |
| `type` | string | yes | 1 to 256 characters; printable ASCII | The media type, sent as the upload's `Content-Type` |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `blobId` | string | |
| `size` | integer | |
| `type` | string | |

Content over 144,000 bytes (192,000 base64 characters) is `tooLarge`, checked before it is decoded.

### `send_email`

Sends a plain-text Email as one of the Account's Identities, in two JMAP requests: the first reads the Identities, the
Mailbox roles and, for a reply, the original's Message-ID; the second creates the Email in Drafts and submits it with
EmailSubmission/set, whose `onSuccessUpdateEmail` removes `$draft` and moves it from Drafts to Sent. Without a Drafts
Mailbox it is created in Sent; with neither, `invalidArguments`.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `to` | array of object | yes | not empty | Recipients |
| `to[].email` | email | yes | | |
| `to[].name` | string | no | | |
| `cc` | array of object | no | | |
| `cc[].email` | email | yes | | |
| `cc[].name` | string | no | | |
| `bcc` | array of object | no | | |
| `bcc[].email` | email | yes | | |
| `bcc[].name` | string | no | | |
| `subject` | string | yes | | Sent as given; nothing is prefixed for a reply |
| `text` | string | yes | | The plain-text body |
| `from` | email | no | | An Identity's address, or a `+tag` subaddress of it, which is sent as given |
| `identityId` | string | no | not empty | The Identity to send as |
| `replyToEmailId` | string | no | not empty | Threads the Email as a reply: `In-Reply-To` and `References` from the original |
| `attachments` | array of object | no | | Files by blobId, from `upload_blob` or an attachment `read_email` listed in the same Account |
| `attachments[].blobId` | string | yes | not empty | |
| `attachments[].type` | string | yes | not empty | |
| `attachments[].name` | string | no | not empty | |
| `attachments[].charset` | string | no | not empty | For a text type, the charset its bytes are in |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

The Identity is `identityId`, else the one whose address is `from`, else the one `from` is a `+tag` of, else the
Account's only Identity. When none fits, `invalidArguments` lists up to 20 of the Account's Identities. The From name
is the Identity's.

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `emailId` | string | The sent Email, now in Sent |
| `from` | string | The address it was sent from |
| `identityId` | string | |
| `submissionId` | string | |
| `undoStatus` | string | When the server says: `final`, or `pending` within an undo window |

A refused Email is the SetError's type; a refused Submission is its type, and the message names the draft left
behind (`...; the message stays a draft, Email <id>`). The server's sending rules apply
([jmap-conformance.md](jmap-conformance.md) S2 to S6): what happened to each recipient shows later in the
Submission's `deliveryStatus`, read through `jmap_request` (EmailSubmission/get).

A send is not idempotent: after a timeout or a lost answer, look in Sent or at EmailSubmission/query before sending
again. A send is final unless the Account has an undo window (`undoWindowSeconds`, 0 by default): then `undoStatus`
is `pending` and `jmap_request` can cancel it with EmailSubmission/set (`"undoStatus": "canceled"`) until the window
ends. The tool's description tells the agent both.

### `update_emails`

Moves and keywords for up to 100 Emails in one Email/set; every id gets the same patch.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `ids` | array of string | yes | 1 to 100 items | The Emails |
| `moveToMailboxId` | string | no | not empty | Replaces every Mailbox of each Email with this one; given alone |
| `addToMailboxIds` | array of string | no | | Mailboxes to add |
| `removeFromMailboxIds` | array of string | no | | Mailboxes to remove; never one also in `addToMailboxIds` |
| `keywords` | object of boolean | no | | Keyword to true (set) or false (clear), e.g. `{"$seen": true, "$flagged": false}` |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `updated` | array of string | The ids changed |
| `notUpdated` | object of SetError or null | Id to SetError, such as `{"type": "notFound"}` |

`moveToMailboxId` with either list, a Mailbox in both lists, or nothing to change is `invalidArguments` before any
request. Any id not updated marks the result `isError`, though the others were changed. An Email keeps at least one
Mailbox; the server refuses a patch that would leave it none.

### `list_grants`

Who reaches an Account by a Grant, and with which Role, in one Grant/get (`urn:cubby:ext:grants`,
[jmap-conformance.md](jmap-conformance.md) GR1). Any member of the Account may list them, a reader included; a User
the Account is only shared with (Object shares) is refused, `accountNotSupportedByMethod`.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `grants` | array of object | Every Grant on the Account, a Personal Account owner's first |
| `grants[].id` | string | The Grant; `owner` for a Personal Account owner's own |
| `grants[].principalId` | string | The holder, by Principal id (their Personal Account id) |
| `grants[].email` | string | The holder's Primary Address |
| `grants[].name` | string | The holder's display name, else their Primary Address |
| `grants[].role` | string | `reader`, `member` or `admin` |
| `grants[].isOwner` | boolean | Whether it is a Personal Account owner's own Grant, which never changes |

The text is cut at 40,000 bytes, some 250 Grants with addresses and names of ordinary length; an Account holds at
most 200 by default.

### `set_grant`

Gives one User a Grant on an Account, changes its Role, or revokes it, in two JMAP requests: Grant/get finds the
User's Grant, then Grant/set creates, updates or destroys it ([jmap-conformance.md](jmap-conformance.md) GR3). The
server checks, audits and pushes the change as it does the admin API's `/admin/grants` writes.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `principalId` | string | yes | 1 to 256 characters | The User, by Principal id: from `list_grants`, or `Principal/query` through `jmap_request` |
| `role` | string | yes | | `reader`, `member` or `admin`; `none` revokes the Grant |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `principalId` | string | |
| `change` | string | `created`, `updated` or `destroyed` |
| `grantId` | string or null | The Grant; null once destroyed |
| `role` | string or null | The Role now held; null once destroyed |

A refused change is its SetError's type: `forbidden` for anyone but an admin of the Account or the Operator, and for
the owner's own Grant; `invalidProperties` for a Principal the caller may not see; `overQuota` past the Operator's
Grant caps. Revoking a Grant the User does not hold is `notFound` before any write. Setting the Role a User already
holds writes it again, so the tool is idempotent; revoking is destructive, and the tool's description asks the agent to
confirm with the user first.

### `list_calendars`

Every Calendar of an Account the credential sees, by Calendar/get (`urn:ietf:params:jmap:calendars`). A sharee sees
only the Calendars shared with them ([jmap-conformance.md](jmap-conformance.md) CAL1).

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `total` | integer | Calendars listed by the server |
| `accountId` | string | |
| `note` | string | When the Calendars pass 40,000 bytes: how many are listed |
| `calendars` | array of object | |
| `calendars[].id` | string | For `search_events`' `inCalendar` and `create_event`'s `calendarId` |
| `calendars[].name` | string | |
| `calendars[].description` | string or null | |
| `calendars[].color` | string or null | |
| `calendars[].isDefault` | boolean | The Calendar a new event goes in by default; it cannot be destroyed |
| `calendars[].isSubscribed` | boolean | As the credential's User has it |
| `calendars[].isVisible` | boolean | As the credential's User has it |
| `calendars[].timeZone` | string or null | |
| `calendars[].myRights` | object | The credential's CalendarRights (`mayReadItems`, `mayWriteAll`, `mayDelete`, ...) |

### `search_events`

CalendarEvent/query, then CalendarEvent/get of the page's ids by back-reference, in one request.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |
| `filter` | object | no | | A FilterCondition or FilterOperator (JMAP Calendars §5.11.1), passed to the server as given: `inCalendar`, `after`, `before`, `text`, `title`, `uid`, ...; default none |
| `expandRecurrences` | boolean | no | | Each occurrence of a recurring event in the window as an event of its own, with a synthetic id; default false |
| `timeZone` | string | no | 1 to 256 characters | The IANA time zone `after` and `before`, and a floating event's `utcStart` and `utcEnd`, are read in; default `Etc/UTC` |
| `sort` | array of object | no | | Comparators; default `[{"property": "start", "isAscending": true}]` |
| `sort[].property` | string | yes | | `start`, `uid`, `id`, `created` or `updated` |
| `sort[].isAscending` | boolean | no | | |
| `limit` | integer | no | 1 to 100 | Events in the page; default 20 |
| `position` | integer | no | at least 0 | Where the page starts; default 0 |

| Returns | Type | Meaning |
|---|---|---|
| `total` | integer or null | Events, or occurrences when expanded, the query matches |
| `position` | integer | Where the page starts |
| `nextPosition` | integer or null | Pass it as `position` for the next page; null on the last |
| `accountId` | string | |
| `note` | string | When the page passes 40,000 bytes: it was cut |
| `events` | array of object | In the query's order |
| `events[].id` | string | The event, or `<event id>_<recurrence id>` for an occurrence |
| `events[].baseEventId` | string | When an occurrence: the event it belongs to |
| `events[].recurrenceId` | string | When an occurrence: which one |
| `events[].calendarIds` | object of boolean | The event's one Calendar |
| `events[].title` | string | |
| `events[].start` | string | A local date-time in `timeZone` |
| `events[].duration` | string | |
| `events[].timeZone` | string or null | Null for a floating event |
| `events[].showWithoutTime` | boolean | Whether it is all-day |
| `events[].utcStart` | string | When the server can compute it: the start in UTC |
| `events[].utcEnd` | string | When the server can compute it: the end in UTC |
| `events[].status` | string | `confirmed`, `tentative` or `cancelled` |
| `events[].recurrenceRule` | object or null | The rule a recurring event follows; null for an occurrence |

A property the event does not have is left out of its entry. An expanded query needs a FilterCondition with both
`after` and `before`, at most 800 days apart, and at most 1,000 occurrences of one event or 10,000 in all
([jmap-conformance.md](jmap-conformance.md) CAL12); past that it is the server's `invalidArguments`,
`expandDurationTooLarge` or `cannotCalculateOccurrences`. Without `expandRecurrences` a recurring event is listed
once, by its first start. Text matches word prefixes (CAL13).

### `read_event`

One event whole, by CalendarEvent/get with no `properties`: every JSCalendar property it has (RFC 8984, as
[jmap-conformance.md](jmap-conformance.md) CAL4 narrows it) and JMAP's own.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `id` | string | yes | 1 to 256 characters | The event, or an occurrence's synthetic id |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |
| `maxBytes` | integer | no | 1,000 to 200,000 | The most bytes of result JSON returned; default 40,000 |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `event` | object | The CalendarEvent as the server answered it |

An unknown id, or a synthetic id that names no occurrence, is `notFound`. A sharee reads a private event's metadata
only (CAL10). The text is cut at `maxBytes`; an event's JSON may be up to 256 KiB.

### `create_event`

Creates one event in one CalendarEvent/set. The server fills `uid`, `created` and `updated` and checks the event
([jmap-conformance.md](jmap-conformance.md) CAL3, CAL4). No scheduling message is sent: participants are stored but
not told.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `calendarId` | string | yes | 1 to 256 characters | The Calendar, from `list_calendars` |
| `event` | object | yes | | The event's JSCalendar properties, e.g. `{"title": "Review", "start": "2026-12-14T10:00:00", "timeZone": "Europe/Berlin", "duration": "PT1H"}`; any `calendarIds` in it is replaced |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `eventId` | string | The new event |

A refused create is its SetError's type, such as `invalidProperties` naming the property. A create is not idempotent:
after a timeout or lost answer, search for it before creating again.

### `update_event`

Changes one event with a PatchObject, in one CalendarEvent/set. Through a synthetic id it changes that occurrence
alone, as an override; through the event's own id, every occurrence ([jmap-conformance.md](jmap-conformance.md)
CAL9). No scheduling message is sent.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `id` | string | yes | 1 to 256 characters | The event, or an occurrence's synthetic id |
| `patch` | object | yes | | A PatchObject (RFC 8620 §5.3): property or path to its new value, null to remove it; `calendarIds` moves it to another Calendar |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `eventId` | string | The id given |

A refused update is its SetError's type: `notFound`, `invalidProperties`, `invalidPatch`, or `forbidden` without the
right. The same patch again writes the same values, so the tool is idempotent.

### `delete_event`

Destroys one event, in one CalendarEvent/set. Through a synthetic id it removes that occurrence alone. No
cancellation is sent, and it cannot be undone; the tool's description asks the agent to confirm with the user first.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `id` | string | yes | 1 to 256 characters | The event, or an occurrence's synthetic id |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `eventId` | string | The id given |

A refused destroy is its SetError's type: `notFound` once it is gone, `forbidden` without the right.

### `list_address_books`

Every Address book of an Account the credential sees, by AddressBook/get (`urn:ietf:params:jmap:contacts`). A sharee
sees only the books shared with them ([jmap-conformance.md](jmap-conformance.md) K1).

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `total` | integer | Address books listed by the server |
| `accountId` | string | |
| `note` | string | When the books pass 40,000 bytes: how many are listed |
| `addressBooks` | array of object | |
| `addressBooks[].id` | string | For `search_contacts`' `inAddressBook` and `create_contact`'s `addressBookId` |
| `addressBooks[].name` | string | |
| `addressBooks[].description` | string or null | |
| `addressBooks[].isDefault` | boolean | It cannot be destroyed |
| `addressBooks[].isSubscribed` | boolean | As the credential's User has it |
| `addressBooks[].myRights` | object | The credential's AddressBookRights (`mayRead`, `mayWrite`, `mayShare`, `mayDelete`) |

### `search_contacts`

ContactCard/query, then ContactCard/get of the page's ids by back-reference, in one request.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |
| `filter` | object | no | | A FilterCondition or FilterOperator (RFC 9610 §3.3.1), passed to the server as given: `text`, `inAddressBook`, `name`, `email`, `phone`, ...; default none |
| `sort` | array of object | no | | Comparators; default none, which is by id |
| `sort[].property` | string | yes | | `created`, `updated`, `name/given`, `name/surname` or `name/surname2` |
| `sort[].isAscending` | boolean | no | | |
| `limit` | integer | no | 1 to 100 | Contacts in the page; default 20 |
| `position` | integer | no | at least 0 | Where the page starts; default 0 |

| Returns | Type | Meaning |
|---|---|---|
| `total` | integer or null | Contacts the query matches |
| `position` | integer | Where the page starts |
| `nextPosition` | integer or null | Pass it as `position` for the next page; null on the last |
| `accountId` | string | |
| `note` | string | When the page passes 40,000 bytes: it was cut |
| `contacts` | array of object | In the query's order |
| `contacts[].id` | string | |
| `contacts[].addressBookIds` | object of boolean | The books it is in that the credential sees |
| `contacts[].kind` | string | `individual`, `group`, `org`, ... |
| `contacts[].name` | object | JSContact Name: `full`, `components` |
| `contacts[].emails` | object of object | Id to EmailAddress: `address`, `contexts`, `label` |
| `contacts[].phones` | object of object | Id to Phone: `number`, `features`, `contexts` |
| `contacts[].organizations` | object of object | Id to Organization: `name`, `units` |

A property the card does not have is left out of its entry. Text matches word prefixes and quoted phrases, case and
accents folded ([jmap-conformance.md](jmap-conformance.md) K7).

### `read_contact`

One contact whole, by ContactCard/get with no `properties`: its JSContact Card (RFC 9553) with `id` and
`addressBookIds`.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `id` | string | yes | 1 to 256 characters | The contact |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |
| `maxBytes` | integer | no | 1,000 to 200,000 | The most bytes of result JSON returned; default 40,000 |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `contact` | object | The ContactCard as the server answered it |

An unknown id is `notFound`. The text is cut at `maxBytes`; a card's JSON may be up to 256 KiB, a photo's `data:` URI
included until it is stored as a blob ([jmap-conformance.md](jmap-conformance.md) K6).

### `create_contact`

Creates one contact in one ContactCard/set. The server fills `uid`, `@type`, `version`, `created` and `updated`
([jmap-conformance.md](jmap-conformance.md) K5).

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `addressBookId` | string | yes | 1 to 256 characters | The Address book, from `list_address_books` |
| `contact` | object | yes | | The Card's JSContact properties, e.g. `{"name": {"full": "Ada Lovelace"}, "emails": {"e1": {"address": "ada@example.net"}}}`; any `addressBookIds` in it is replaced |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `contactId` | string | The new contact |

A refused create is its SetError's type, such as `invalidProperties` or `overQuota` (K4). A create is not
idempotent: after a timeout or lost answer, search for it before creating again.

### `update_contact`

Changes one contact with a PatchObject, in one ContactCard/set.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `id` | string | yes | 1 to 256 characters | The contact |
| `patch` | object | yes | | A PatchObject (RFC 8620 §5.3): property or path to its new value, null to remove it; `addressBookIds/<id>` adds it to a book or, with null, takes it out |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `contactId` | string | The id given |

A refused update is its SetError's type: `notFound`, `invalidProperties`, `invalidPatch`, or `forbidden` without
`mayWrite` on every book the card is in. A card keeps at least one Address book.

### `delete_contact`

Destroys one contact, from every Address book it is in, in one ContactCard/set. It cannot be undone; the tool's
description asks the agent to confirm with the user first.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `id` | string | yes | 1 to 256 characters | The contact |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

| Returns | Type | Meaning |
|---|---|---|
| `accountId` | string | |
| `contactId` | string | The id given |

A refused destroy is its SetError's type: `notFound` once it is gone, `forbidden` without the right.

## What the tools cannot do

- Read or write a local file. Blobs cross as tool content only, up to 144,000 bytes of binary each way.
- Reach the admin API: no Users, Accounts, app passwords, Domains or settings. Grants are read and changed through
  JMAP's Grant type (`list_grants`, `set_grant`), never the admin API.
- Push. The server offers no resources or notifications; an agent that waits for mail polls `search_emails`, or
  `Email/changes` through `jmap_request`.
- Send HTML, save a draft without sending, or cancel a send, except through `jmap_request`.
- Create, rename or destroy a Mailbox, or destroy an Email, except through `jmap_request`.
- Create, rename, share or destroy a Calendar or an Address book, send invitations or replies
  (`sendSchedulingMessages`), read free/busy, or change more than one event or contact a call, except through
  `jmap_request`.
- Sieve, vacation and Object shares, except through `jmap_request`.

Source: `packages/cli/src/mcp.ts` (the tools), `packages/cli/src/jmap-client.ts` (retries, problems),
`packages/cli/src/client.ts` (timeout, `CUBBY_URL` check); [ADR 0055](adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md),
[ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md).
