# A send-only app password may submit a raw message over HTTP, through SMTP submission's path

Status: Accepted, amended by ADR 0068 (decided 2026-12-08)

Decided 2026-12-08 by the owner. Amends [ADR 0065](0065-app-passwords-may-be-restricted-to-named-permissions.md),
which left a send-only password reaching SMTP submission alone and a way to send over HTTP for later.

## Context

A send-only app password (`allow: ["mail:send"]`) suits a device or service that only sends. Many of them, a
serverless function or a script behind a proxy that blocks port 465, can make an HTTPS request but cannot hold an
SMTP session. Over HTTP the password reaches nothing: every route refuses it at the edge, and the Account refuses any
context of it that does not come from SMTP.

Three shapes were weighed:

- **EmailSubmission/set.** It submits an existing Email by id. A send-only password cannot read or create mail, but
  `emailId` may name any stored Email, so the password could forward the Account's mail to anyone without reading it.
  It also answers with state (the Submission, the Session) that a send-only password is not meant to see.
- **A structured compose method** (fields in, MIME built by the server). A new API surface to design and keep, with
  its own rules for attachments and headers, for what clients already produce as MIME.
- **A raw-message route over SMTP submission's path.** The client sends the message it would send over SMTP. The
  server applies the same checks, assembly and Account ops, and answers with the queue id SMTP answers with.

## Decision

- **`POST /submit` takes one RFC 5322 message** (`Content-Type: message/rfc822`, SMTP's size limit) and runs it
  through what an SMTP transaction runs:
  1. the Account's `preflight` for the envelope sender;
  2. the recipient count, budget and outbound sandbox checks;
  3. `prepareSubmission` (the From Identity, assembly with Bcc stripped, one R2 put);
  4. one `submit`, with its retry key.

  No Email is stored and no Sent copy is filed; a failure is a DSN in the Inbox, as for
  SMTP ([ADR 0037](0037-smtp-outcomes-are-dsns-filed-in-the-sending-account.md)). Amended 2026-12-10 by
  [ADR 0068](0068-a-send-as-a-shared-accounts-identity-files-a-sent-copy-there.md): a send as a Shared Account's
  Identity files a copy in that Account's Sent, as over SMTP.
- **The envelope** is the query's `from` and `rcpt` (repeatable) when given, else From's address and the addresses of
  To, Cc and Bcc. Every recipient must pass, or nothing is sent: HTTP has no per-recipient reply to refuse one with.
- **The rules are SMTP's**:
  - an app password only;
  - `mail:send` when restricted;
  - never read only;
  - a member or admin Role on the sender's Account within `accountIds`;
  - the sending suspension and the budgets.

  Each refusal carries SMTP's text with an HTTP status for its reply class, and says no more about other addresses
  than SMTP does.
- **A send-only password passes both gates for this route alone.** The edge lets it through for `POST /submit` only.
  The Account accepts its context on a new entry, `via: "httpSubmit"`, beside `"smtp"`, so the Account and the
  placement record tell the two apart.
- **The answer is `202 {"id": "<queue id>"}`**, the id SMTP reports in `250 2.0.0 Ok: queued as <id>`, and nothing
  else.

## Consequences

- A send-only password can send from anywhere HTTPS reaches, and still reads nothing and stores nothing.
- The route is not behind `smtp.enabled`: that switch turns off the SMTP listener and its bridge, and sending over
  JMAP was never behind it either. Stopping a sender is the Account's sending suspension or revoking its password.
- A message without its own Message-ID is never answered as a retry of an earlier request, as SMTP answers one only
  within its session (`docs/smtp-conformance.md` E4). A client that retries should set one.
- The body is sent as given: there is no dot-stuffing to undo and no line endings are rewritten, as for a message
  imported over JMAP and submitted.
