# MCP tools

The tools `cubby mcp` serves, as a contract for agent authors and builders: each tool's inputs, output, errors, the
app password it needs and what it cannot do. It describes the code of 0.1.0 as read and run against `wrangler dev`
on 2026-12-05. `packages/cli/test/mcp-doc.test.ts` reads this file and fails when the tool list, an input field, its
type, whether it is required, its limits or a tool's annotations stop matching what the server registers.

How to create the app password, start the server and add it to an MCP host is in
[building.md section 5](building.md#5-agents-through-mcp) and [packages/cli/README.md](../packages/cli/README.md)
("MCP server for agents"). Why it is a local server over JMAP is
[ADR 0055](adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md).

## What you can depend on

Cubby is alpha. [building.md section 8](building.md#8-stability) puts the MCP server's tool names and input schemas
inside the contract: a change to them is recorded in [CHANGELOG.md](../CHANGELOG.md), and before 1.0 a minor version
may still make one. The tool headings and inputs tables below are that part. The annotations table is checked
against the server by the same test, but building.md does not list annotations in the contract.

The output shapes and error codes below are what the code returns today. They are written down so you can parse them,
but they are not yet covered by the contract, and the text of an error message never is: match on the code before the
colon, not on the words after it.

Expect these to change, from the [roadmap](../README.md#roadmap):

- Typed tools are planned in place of the raw `jmap_request` tool. Code that sends raw JMAP through it is the most
  likely to need changes; prefer a typed tool where one exists.
- An undo for a send through MCP, and a remote MCP endpoint, are planned. Today the server runs only on stdio, on the
  agent's host.
- The MCP server is planned to work against any JMAP server, using Cubby's extensions where a server offers them.

## The server

- **Transport**: stdio only. The host starts `cubby mcp` with one credential (`CUBBY_URL` and `CUBBY_TOKEN`, or
  `--profile <name>`); every tool acts as that credential. `CUBBY_URL` is an origin with no path: `https:`, or
  `http:` on a loopback host.
- **Identity**: the server reports its name as `cubby` and its version as Cubby's release (`0.1.0`). It offers tools
  only: no resources and no prompts.
- **Requests**: every tool speaks JMAP to the deployment as a Bearer token. Each HTTP attempt waits 30 s for an answer
  (`cubby mcp --timeout <seconds>` changes it); a 429 or 503 is retried after its `Retry-After` (at most 120 s), up
  to six attempts in all.
- **The Session**: read at the first tool call that needs it and kept until an API response names another
  `sessionState`, so a new Grant or share shows without a restart.
- **`accountId`**: every tool but `session` and `jmap_request` takes it, and it defaults to the Session's primary
  mail Account (`primaryAccounts["urn:ietf:params:jmap:mail"]`), normally the User's Personal Account. `session`
  lists the others.
- **Inputs**: checked against the schemas below before the tool runs. A field the schema does not name is ignored.

## Results

A successful result is one text content item holding JSON, except `download_blob`, which returns two content items.
No tool declares an output schema or returns `structuredContent`.

Every result is bounded in UTF-8 bytes so it cannot flood the agent's context: 40,000 by default, up to 200,000 where
a tool takes `maxBytes`. `list_mailboxes`, `search_emails` and `read_email` leave out whole entries until their JSON
fits and say so, so their JSON is always valid. Every other tool cuts the text at its limit, which only `session` and
`jmap_request` come near: a cut result is not valid JSON, and ends with a line `[truncated: the result has <n> bytes
and the limit is <m>; ...]`.

## Errors

Every error is a tool result with `isError: true`, never a protocol error or a crash. There are three forms:

1. **Invalid input**, from the MCP SDK before the tool runs: the text starts `MCP error -32602: Input validation
   error:` and names the field, for example `Too big: expected number to be <=100 at limit`.
2. **A problem**: the text is `<code>: <message>`. The codes:

   | Code | When |
   |---|---|
   | `invalidArguments` | The tool's own checks: an `update_emails` patch that contradicts itself or is empty, a sender that names no Identity, content that is not base64, a blob path step of `.` or `..`, no primary mail Account in the Session, an Account with neither Drafts nor Sent |
   | `notFound` | The Email, blob or `replyToEmailId` does not exist in the Account, or has no Message-ID to reply to |
   | `accountNotFound` | `download_blob` or `upload_blob` named an Account outside the Session; from the server, any tool's Account is outside the credential's reach |
   | `tooLarge` | A binary blob over 144,000 bytes, or a typed result that would not fit even with no entries |
   | `timeout`, `networkError` | No answer within the timeout, or the deployment could not be reached |
   | `invalidResponse` | The server's answer lacked what the tool reads |
   | `httpError` | An HTTP failure whose body names no problem type, such as a wrong app password (401, `Missing or invalid credential`) |
   | any other | The server's own: a JMAP method error type (`accountReadOnly`, `unsupportedFilter`, `requestTooLarge`, ...), the SetError type of a refused create (`invalidProperties`, ...), or the problem type of an HTTP failure (`forbidden` for an upload refused with 403, `urn:ietf:params:jmap:error:unknownCapability` for a `using` the Session lacks). The conformance documents define them. |

   When the server gives no description, the message names the method the tool called (`accountReadOnly: Email/set
   was refused, and the server gave no description`); the code is what to read.
3. **A partial result** from `jmap_request` and `update_emails`: the usual JSON, marked `isError: true` because some
   part of it failed. The JSON says which.

## Annotations

The MCP tool annotations each tool declares. A client that asks before a destructive tool runs asks before
`jmap_request` and `send_email`. A hint left unset (`-`) takes MCP's default: `readOnlyHint` false,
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

## What each tool needs

The server enforces the app password's scope ([ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md)) and the
User's Role on each Account; the tools add no rule of their own. A password limited with `--account` reaches only
those Accounts: any other is `accountNotFound`.

| Tool | Read-only password | Role on the Account |
|---|---|---|
| `session` | works | any |
| `list_mailboxes`, `search_emails`, `read_email`, `download_blob` | works | reader or above |
| `update_emails` | refused, `accountReadOnly` | member or admin; a reader may set only its own `$seen` |
| `upload_blob` | refused, `forbidden` (HTTP 403) | member or admin |
| `send_email` | refused, `accountReadOnly` | member or admin, and the Account has an Identity to send as |
| `jmap_request` | reads work; every other method is `accountReadOnly` | what each method needs |

No tool reaches the admin API, so whether the password is scoped makes no difference to what the tools can reach
beyond the scope itself.

## Tools

In each inputs table, Type is the JSON Schema type the server declares (`email` is a string in email format), Limits
are the bounds it declares, and a field named `to[].email` is a field of each entry of the `to` array. Defaults are
applied by the tool, not declared in the schema.

### `session`

The credential's JMAP Session, summarised. Account ids from here go in every other tool's `accountId`.

No inputs.

Returns `username`, `accounts` (by id: `name`, `isPersonal`, `isReadOnly`, and `capabilities`, the account
capability URIs), `capabilities` (the Session's capability URIs), `primaryAccounts` (capability URI to Account id) and
`coreLimits` (the `urn:ietf:params:jmap:core` capability, with `maxCallsInRequest`, `maxObjectsInGet` and the other
limits). The text is cut at 40,000 bytes.

### `jmap_request`

One raw JMAP request (RFC 8620 §3.3): any method the server supports, which covers what no typed tool does
(contacts, calendars, Sieve, vacation, Principals, sharing, Mailbox changes, destroys, `Email/changes`, cancelling a
send).

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `methodCalls` | array of [string, object, string] | yes | not empty | Invocations as `[name, arguments, callId]`; back-references (`#ids`) work across them |
| `using` | array of string | no | | Capability URIs; default every capability in the Session |
| `maxBytes` | integer | no | 1,000 to 200,000 | The most bytes of response JSON returned; default 40,000 |

Returns `{"methodResponses": [...]}` exactly as the server answered, without `sessionState` or `createdIds`, cut at
`maxBytes`. The result is marked `isError` when any response is an `["error", ...]` invocation; a SetError inside a
`/set` response (`notCreated`, `notUpdated`, `notDestroyed`) does not mark it. An HTTP-level failure, such as a `using`
naming a capability the Session lacks, is a problem (`<code>: <message>`).

It sends whatever it is given as the credential. With a member or admin Role and a password that is not read only,
that includes `Email/set` destroys (up to 500 a call, [jmap-conformance.md](jmap-conformance.md) E11), Mailbox
destroys and sends. The server's limits apply: 16 method calls a request, 500 objects a `/get` or `/set`
([building.md section 7](building.md#7-limits-you-will-hit)).

### `list_mailboxes`

Every Mailbox of an Account, by Mailbox/get.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |

Returns `total`, `accountId`, then `mailboxes`, each with `id`, `name`, `parentId`, `role`, `totalEmails` and
`unreadEmails` (the counts as the credential's User sees them). When they pass 40,000 bytes it lists the first that
fit and adds a `note`; read the rest with `jmap_request` (Mailbox/query with `position`, then Mailbox/get).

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

Returns `total` (`calculateTotal` is always asked), `position`, `nextPosition` (null on the last page; pass it as
`position` for the next), `accountId`, then `emails` in Email/query's order, each with `id`, `threadId`, `mailboxIds`,
`keywords`, `from`, `to`, `subject`, `receivedAt`, `size`, `hasAttachment` and `preview`. When the page passes 40,000
bytes it returns the Emails that fit, adds a `note`, and `nextPosition` follows the last one returned. A filter or
sort the server does not support is its method error (`unsupportedFilter`, `unsupportedSort`).

### `read_email`

One Email with its body as text. It does not mark the Email seen.

| Field | Type | Required | Limits | Meaning |
|---|---|---|---|---|
| `id` | string | yes | not empty | The Email id |
| `accountId` | string | no | 1 to 256 characters | The Account; default the primary mail Account |
| `maxBodyBytes` | integer | no | 100 to 100,000 | The most UTF-8 bytes of body text; default 20,000 |

Returns `id`, `threadId`, `mailboxIds`, `keywords`, `from`, `to`, `cc`, `bcc`, `replyTo`, `subject`, `sentAt`,
`receivedAt`, `messageId`, `inReplyTo`, `references`, `size`, then `body` (the text body parts joined with a newline;
for an HTML-only message, its HTML), `bodyTruncated`, `attachmentCount` and `attachments`: at most 50, each with
`partId`, `blobId`, `type`, `charset`, `name` and `size`, fewer when they would pass the result's limit of 40,000
bytes plus twice `maxBodyBytes` (at most 200,000). An unknown id is `notFound`.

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

The first content item is JSON: `accountId`, `blobId`, `type` (the server's `Content-Type`, else the `type` asked
for), `size` (null when the server sent no length) and, for a text type, `charset` (the one used) and `truncated`.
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

Content over 144,000 bytes (192,000 base64 characters) is `tooLarge`, checked before it is decoded. Returns
`accountId`, `blobId`, `size` and `type`.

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

Returns `accountId`, `emailId`, `from`, `identityId`, `submissionId` and `undoStatus`. A refused Email is the
SetError's type; a refused Submission is its type, and the message names the draft left behind (`...; the message
stays a draft, Email <id>`). The server's sending rules apply ([jmap-conformance.md](jmap-conformance.md) S2 to S6):
what happened to each recipient shows later in the Submission's `deliveryStatus`, read through `jmap_request`
(EmailSubmission/get).

A send is not idempotent: after a timeout or a lost answer, look in Sent or at EmailSubmission/query before sending
again. The tool's description tells the agent that sends cannot be undone. That holds unless the Operator gave the
Account an undo window: then `undoStatus` is `pending` and `jmap_request` can cancel it with EmailSubmission/set
(`"undoStatus": "canceled"`) until the window ends ([docs/parity.md](parity.md) gap 11).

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

`moveToMailboxId` with either list, a Mailbox in both lists, or nothing to change is `invalidArguments` before any
request. Returns `accountId`, `updated` (the ids changed) and `notUpdated` (id to SetError, such as
`{"type": "notFound"}`, or null). Any id not updated marks the result `isError`, though the others were changed. An
Email keeps at least one Mailbox; the server refuses a patch that would leave it none.

## What the tools cannot do

- Read or write a local file. Blobs cross as tool content only, up to 144,000 bytes of binary each way.
- Reach the admin API: no Users, Accounts, Grants, app passwords, Domains or settings.
- Push. The server offers no resources or notifications; an agent that waits for mail polls `search_emails`, or
  `Email/changes` through `jmap_request`.
- Send HTML, save a draft without sending, or cancel a send, except through `jmap_request`.
- Create, rename or destroy a Mailbox, or destroy an Email, except through `jmap_request`.
- Contacts, calendars, Sieve, vacation and sharing, except through `jmap_request`.

Source: `packages/cli/src/mcp.ts` (the tools), `packages/cli/src/jmap-client.ts` (retries, problems),
`packages/cli/src/client.ts` (timeout, `CUBBY_URL` check); [ADR 0055](adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md),
[ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md).
