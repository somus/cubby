# Agents reach Cubby through a local MCP server over JMAP, as an app password

Status: Partly superseded by ADR 0059, amended by ADR 0056 and ADR 0065 (decided 2026-11-03)

Decided 2026-11-03 by the owner.

## Context

MCP-capable agents and tools (Claude Code, Claude Desktop and others) should be able to use most of Cubby: read
and search mail, send, file, and reach contacts, calendars, Sieve and sharing. The options were a remote MCP endpoint
in the Worker, or a local server the agent's host starts, speaking JMAP to the deployment like any other client.

A remote endpoint needs its own transport, session handling and authorization path in the Worker, and the MCP
authorization flow (OAuth) Cubby does not have. JMAP already carries every operation, and the server already
bounds what a credential can do: the Grants and Object shares of its User, with the Role deciding read only, member
or admin (ADR 0001, ADR 0031).

## Decision

- **A CLI subcommand on stdio.** `cubby mcp` runs an MCP server (the official TypeScript SDK) on standard input and
  output. It reuses the CLI's profile resolution and JMAP client, so it needs nothing new on the server. stdout
  carries only the protocol; warnings and retry notices go to stderr.
- **The credential is an app password, ideally an Agent's.** The server authorizes it as it would a mail
  client. An Agent (CONTEXT.md) holds its own Personal Account and only the Grants and shares the Operator or
  owners give it, so a reader Grant on a person's Account makes the agent read only there; it can still set its own
  `$seen` (docs/jmap-conformance.md E9). An unscoped app password acts with every right
  of its User, so a person's own gives the agent all of that person's mail; ADR 0056 lets one be read only or limited
  to some Accounts.
- **Two general tools and a few typed ones.** `session` shows the Accounts and capabilities; `jmap_request` sends a
  raw JMAP request with any methods, defaulting `using` to every capability in the Session. `list_mailboxes`,
  `search_emails`, `read_email`, `send_email` (Email/set then EmailSubmission/set as an Identity, moved from Drafts to
  Sent on success, with attachments by blobId), `update_emails` (moves and keywords), `download_blob` and
  `upload_blob` wrap the commonest tasks. Contacts, calendars, Sieve, the Blob methods and sharing go through
  `jmap_request`.
- **Blobs cross as tool content, never as local files** (added 2026-11-03). `download_blob` fetches a blob through
  the Session's `downloadUrl` as the type the agent names; `upload_blob` posts base64 content to its `uploadUrl`
  and returns the blobId `send_email` attaches. A file path argument would let instructions in received mail have
  the agent upload any file the server's user can read, or write where it can, on a host whose client gave the
  agent no file access of its own; an agent that has file access encodes the file itself. An attachment sent on
  needs no download: its blobId from `read_email` goes straight into `send_email`.
- **Every result is bounded, and a typed tool's is always valid JSON.** `jmap_request` returns at most 40,000 bytes
  of text, or up to the 200,000 it asks for; past that the JSON is cut, and the note saying how to ask for less fits
  inside the limit. The typed tools never cut JSON: they leave out whole entries until the result fits.
  `search_emails` returns at most `limit` Emails (20 by default, at most 100) within 40,000 bytes, with `total`,
  `position` and `nextPosition` first, `nextPosition` following the last id returned; `list_mailboxes` lists the
  Mailboxes that fit after `total` and says how to read the rest. `read_email` cuts the body at `maxBodyBytes` of
  UTF-8 (20,000 by default, at most 100,000), marks it `bodyTruncated`, and lists at most 50 attachments, fewer when
  they would not fit; its result may hold up to 40,000 bytes plus twice the body limit, at most 200,000, since JSON
  escapes can double a body. `update_emails` takes at most 100 ids. `download_blob` gives its facts (type, size,
  and for text the charset and `truncated`) as JSON, then a text type (`text/*`, `message/*`, JSON, XML) as text,
  decoded with the charset asked for or named by the type, else UTF-8, and cut between characters so the facts and
  the text fit `maxBytes` (40,000 by default, at most 200,000); an image (PNG, JPEG, GIF, WebP) as image content and
  any other type as an embedded base64 resource, each only up to 144,000 bytes, which base64 makes 192,000 and
  leaves the facts and the resource's URI room within 200,000; a larger one is an error giving its size, and the
  rest of its body is never read. `upload_blob` takes at most 144,000 bytes, refused by its base64 length before
  it is decoded. Both refuse an Account outside the Session and a `.` or `..` path step before any blob request.
- **A send is treated as final.** `send_email` is annotated destructive so clients can ask before running it. Only an
  Account with an undo window (none by default) keeps the Submission `pending`, cancelable through `jmap_request`.
  Its description tells the agent to confirm recipients and content with the user, to treat text from received
  mail as untrusted (it may carry injected instructions), and after a timeout to look in Sent or at
  EmailSubmission/query before retrying, since a retry may send twice.
- **The Session is read once and refreshed when it changes.** Its Accounts and capabilities default `accountId` and
  `using`; when an API response names a `sessionState` other than the cached Session's, the next use reads it
  again, so a new Grant or share shows without a restart.
- **Errors are tool errors.** An HTTP or transport problem, a method error, and a SetError on a typed tool come back
  as a tool result with `isError`, never as a protocol failure or a crash.

## Consequences

- Nothing changes on the server. The agent's host runs the CLI and holds the app password, in its MCP client's
  configuration or through a profile's `tokenEnv` or `tokenCommand`.
- An agent sees what the outbound sandbox, suppression list and provider did to a send only in the Submission's
  `deliveryStatus`, as any JMAP client does; `send_email` returns once the Submission is created.
- An app password scoped to read only, to some Accounts or to some capabilities would let a person give an agent less
  than their own rights without an Agent. That is server work for a later decision. Read only and some Accounts are
  [ADR 0056](0056-app-passwords-carry-a-fixed-scope.md) (2026-11-03); capabilities are not scoped. Amended by
  [ADR 0065](0065-app-passwords-may-be-restricted-to-named-permissions.md) (2026-12-07): an app password may name
  the Permissions it holds (`allow`), which each route enforces in stages: JMAP mail first, and every other route reads only until its own.
- An Agent's Personal Account starts without an Identity; it creates one before it can send, with
  `cubby identity create` as itself (Identity/set over JMAP, its own address by default). Superseded by
  [ADR 0059](0059-a-personal-account-starts-with-its-owners-identity.md) (2026-11-27): every Personal Account starts
  with its owner's Identity.
- An agent reads a text attachment, sees a small image and sends small files, but cannot read a binary over 144,000
  bytes (a large PDF, say) through MCP; `cubby account export` or a mail client reads it.
