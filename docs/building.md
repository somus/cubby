# Building on Cubby

Section 3's requests and the MCP setup of section 5 were run against a local `wrangler dev` on 2026-12-05 (see "A
local deployment" below); the rest was written from the code on 2026-12-03. None of it has been run against a
deployed Worker.

This is for people writing a mail client, a script or an agent against a Cubby deployment. It assumes the deployment
is up and you have a User. Placeholders: `https://mail.example.com` is the deployment's canonical host (the
`canonicalHost` setting), `example.com` a Domain it serves, `$CUBBY_APP_PASSWORD` an app password.

## 1. What you build against

The contract is the published protocols: JMAP, IMAP and SMTP submission, CalDAV, CardDAV, and the MCP server's tool
names, input schemas, result shapes and error codes. There is no SDK: use any standard client library for the protocol. Where Cubby departs from
an RFC, narrows it or picks one reading of it, the conformance documents say so item by item:
[JMAP](jmap-conformance.md), [IMAP](imap-conformance.md), [SMTP submission](smtp-conformance.md),
[CardDAV](carddav-conformance.md), [CalDAV](caldav-conformance.md). [parity.md](parity.md) says which functions each
route (JMAP, IMAP/SMTP, CLI, MCP, DAV) can perform.

Client code the project runs against Cubby: the Rust [jmap-client](https://github.com/stalwartlabs/jmap-client) crate
(the only run covering RFC 8887 WebSocket), the aerc, meli and Bulwark clients, swaks and Python's smtplib for SMTP,
and python-caldav's caldav-server-tester for CalDAV. Results are pinned in `packages/conformance/expected/`.

Source: `packages/conformance/README.md`; `CHANGELOG.md`.

### A local deployment

To try requests before you have a deployment, or without touching it, run one on your machine from a checkout. It
needs Bun and Node (CONTRIBUTING.md, "Set up") and no Cloudflare account:

```sh
bun install
bun run conformance --serve
```

It starts `wrangler dev` with fresh state, sets it up with the Domain `conformance.test`, and prints its origin
(`https://localhost:<port>`, a free port unless `CUBBY_CONFORMANCE_PORT` names one), the path of the throwaway CA its
certificate is signed with, two Users (`primary@conformance.test`, `secondary@conformance.test`) with an app password
each, and the Operator's app password. IMAP and SMTP submission listen on 127.0.0.1:1993 and 127.0.0.1:1465 with
implicit TLS ([ops/imap.md](ops/imap.md)), so one runs at a time. It runs until Ctrl-C, and the next start begins
empty again.

- Trust the CA per command: `curl --cacert <ca path>`, or `NODE_EXTRA_CA_CERTS=<ca path>` for Node, Bun and the
  `cubby` CLI.
- The CLI works against it as the Operator: `CUBBY_URL=https://localhost:<port> CUBBY_TOKEN=<the Operator's app
  password>`, so the `cubby app-password` commands of section 2 make scoped passwords there.
- Mail arrives through `wrangler dev`'s local email route; each POST delivers one message:

  ```sh
  printf 'From: a@example.net\r\nTo: primary@conformance.test\r\nSubject: Test\r\n\r\nBody\r\n' |
    curl -s --cacert <ca path> --data-binary @- \
    'https://localhost:<port>/cdn-cgi/local/email?from=a@example.net&to=primary@conformance.test'
  ```

- Sent mail goes only to Miniflare's `send_email` stub, which lists each message in
  `.conformance/serve/wrangler.log`; nothing leaves the machine.

Source: `packages/conformance/src/cli.ts` (`serve`), `server.ts`, `seed.ts`; `docs/ops/imap.md` (the local mail
bridge); `docs/checklists/imap-aerc.md` (the local email route).

## 2. Credentials

Programs authenticate with an **app password**: a revocable secret issued to one User for one client
([ADR 0006](adr/0006-human-login-through-cloudflare-access.md)). Humans log in to Cubby's own client through
Cloudflare Access instead: `POST /auth/login` checks the Access JWT and issues a session token. A program cannot
complete an Access flow, which is why the API host does not sit behind Access and why programs use app passwords.
`/account/*` (a User's own app passwords) accepts only a session token; nothing else a program needs does.

An app password may carry a scope, fixed when it is created, that only takes rights away
([ADR 0056](adr/0056-app-passwords-carry-a-fixed-scope.md),
[ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)):

| Scope | Effect |
|---|---|
| none | Every right of its User: their Grants, their Object shares and, for an Operator, the admin API. |
| `--read-only` | Writes nothing on any Account: JMAP answers every non-read method `accountReadOnly`, uploads are 403, IMAP SELECT acts as EXAMINE and every write is `NO [NOPERM]`, SMTP MAIL is `550 5.7.1`, DAV writes are 403. Not even `$seen` is set; JMAP never sets it on read anyway. Push subscriptions may still be made. |
| `--account <id>` (repeatable, at most 100) | Reaches only those Accounts. The Session lists only them; any other is `accountNotFound`. Rights within them follow the User's live Grants and shares. IMAP and DAV need the Personal Account in the list: without it IMAP login is `NO [AUTHORIZATIONFAILED]` and `/dav/` is 403. |
| `--allow <names>` (comma-separated, naming `read`) | Holds only those Permissions: `read`, `mail:organise`, `mail:compose`, `mail:destroy`, `mail:send`, `contacts:write`, `calendars:write`, `manage`. Every route refuses the rest: JMAP `forbidden` (a SetError for one object of a `/set`), IMAP `NO [NOPERM]`, SMTP MAIL `550 5.7.1`, DAV and uploads 403. Each Account's `urn:cubby:ext` in the Session shows `appPassword: { allow }`. Not with `--read-only`. |
| `--allow mail:send` | The one list without `read`: sends over SMTP submission as its User may, over SMTP or as a raw message to `POST /submit`, and nothing else. IMAP login is `NO [AUTHORIZATIONFAILED]` and every other HTTP route 403, each with `This app password may only send mail`. For a device or service that only sends, such as a printer, an alerting job or a relay. |

Any scoped password is refused by the admin API (403). [parity.md](parity.md#a-restricted-app-password) says what
each Permission opens on each route.

Create one with the CLI. `cubby app-password` uses the Operator routes of the admin API
([admin-api.md](admin-api.md)), so an Operator runs it:

```sh
cubby user list                                     # find the User's id
cubby app-password create my-client --user-id <user id> --read-only --account <account id>
cubby app-password list --user-id <user id>         # shows readOnly and accountIds (null for every Account)
cubby app-password delete <app password id>         # revoke
```

The secret is printed once; `--save-profile <name>` stores it in `~/.config/cubby/profiles.json` instead. There is
no edit: a different scope is a new password and a revoke. After a revoke, an isolate that cached the credential may
accept it for up to 60 s; the Push hub closes its open push connections and drops its Web Push subscriptions when it
next revalidates them.

A User who is not an Operator can manage their own app passwords only through `/account/app-passwords`, which takes a
session token from an Access login; Cubby ships no client that does this, so in practice the Operator issues them.

For an agent that sends or files, or that should not act as a person, the Operator can create an Agent (a User of
kind `agent`) and give it Grants: reader, member (read, change, send) or admin (member plus Grants, Identities,
Sieve and Addresses). Section 5 has the commands.

Source: `packages/worker/src/http/app.ts` (`/auth/login`, `/account/*`, the `/admin/*` scope check);
`packages/worker/src/http/auth.ts` (60 s cache); `packages/worker/src/admin/service.ts` (`authorize`);
`packages/cli/README.md`; `docs/jmap-conformance.md` C6; `docs/imap-conformance.md` X5; `docs/carddav-conformance.md`
D4; `docs/parity.md` note 34; `CONTEXT.md` (Role).

## 3. JMAP: a first request

The Session is at `GET /.well-known/jmap`, on the canonical host or on any served Domain (each Domain gets a
`<domain>/.well-known/jmap*` Worker route). There is no `_jmap._tcp` SRV record
([ADR 0062](adr/0062-https-services-get-no-srv-records.md)).

Authenticate on every request with either:

- `Authorization: Bearer <app password>`, or
- `Authorization: Basic base64(<address>:<app password>)`, where the address is one of the User's Personal Account
  Addresses.

A missing or wrong credential is 401 with `WWW-Authenticate: Basic realm="cubby", Bearer realm="cubby"`. The CLI's
own client sends Bearer. Take every other URL from the Session, not from this page: they are built on the canonical
host.

```text
apiUrl         https://mail.example.com/jmap/api
uploadUrl      https://mail.example.com/jmap/upload/{accountId}
downloadUrl    https://mail.example.com/jmap/download/{accountId}/{blobId}/{name}?type={type}
eventSourceUrl https://mail.example.com/jmap/eventsource?types={types}&closeafter={closeafter}&ping={ping}
WebSocket      wss://mail.example.com/jmap/ws   (urn:ietf:params:jmap:websocket)
```

API POSTs must be typed `application/json` (`notJSON` otherwise). Request-level errors are
`application/problem+json`.

**Get the Session** and pick the primary mail Account:

```sh
H="Authorization: Bearer $CUBBY_APP_PASSWORD"
curl -s -H "$H" https://mail.example.com/.well-known/jmap > session.json
ACCOUNT_ID=$(jq -r '.primaryAccounts["urn:ietf:params:jmap:mail"]' session.json)
```

**List Mailboxes:**

```sh
curl -s -H "$H" -H 'Content-Type: application/json' https://mail.example.com/jmap/api -d '{
  "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  "methodCalls": [["Mailbox/get", {"accountId": "'$ACCOUNT_ID'", "ids": null,
    "properties": ["id", "name", "role", "totalEmails", "unreadEmails"]}, "m"]]
}' > mailboxes.json
INBOX_ID=$(jq -r '.methodResponses[0][1].list[] | select(.role == "inbox") | .id' mailboxes.json)
DRAFTS_ID=$(jq -r '.methodResponses[0][1].list[] | select(.role == "drafts") | .id' mailboxes.json)
SENT_ID=$(jq -r '.methodResponses[0][1].list[] | select(.role == "sent") | .id' mailboxes.json)
```

Every Account is created with Inbox, Drafts, Sent, Trash, Junk and Archive; there is no `all` Mailbox
(`jmap-conformance.md` M1).

**The newest ten Emails in the Inbox, with their subjects**, in one request; Email/get takes the ids by
back-reference:

```sh
curl -s -H "$H" -H 'Content-Type: application/json' https://mail.example.com/jmap/api -d '{
  "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  "methodCalls": [
    ["Email/query", {"accountId": "'$ACCOUNT_ID'", "filter": {"inMailbox": "'$INBOX_ID'"},
      "sort": [{"property": "receivedAt", "isAscending": false}], "limit": 10}, "q"],
    ["Email/get", {"accountId": "'$ACCOUNT_ID'",
      "#ids": {"resultOf": "q", "name": "Email/query", "path": "/ids"},
      "properties": ["id", "subject", "from", "receivedAt"]}, "g"]
  ]
}' | jq '.methodResponses[1][1].list'
```

**Send a message.** Find the Identity (a Personal Account starts with one, its owner's address), then create the
draft and submit it in one request; `onSuccessUpdateEmail` moves it from Drafts to Sent. The From address must be the
Identity's, or a `+tag` of it (S6).

```sh
IDENTITY_ID=$(curl -s -H "$H" -H 'Content-Type: application/json' https://mail.example.com/jmap/api -d '{
  "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:submission"],
  "methodCalls": [["Identity/get", {"accountId": "'$ACCOUNT_ID'"}, "i"]]
}' | jq -r '.methodResponses[0][1].list[0].id')
FROM=you@example.com   # the Identity's email

curl -s -H "$H" -H 'Content-Type: application/json' https://mail.example.com/jmap/api -d '{
  "using": ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail", "urn:ietf:params:jmap:submission"],
  "methodCalls": [
    ["Email/set", {"accountId": "'$ACCOUNT_ID'", "create": {"draft": {
      "mailboxIds": {"'$DRAFTS_ID'": true}, "keywords": {"$draft": true, "$seen": true},
      "from": [{"email": "'$FROM'"}], "to": [{"email": "someone@example.org"}],
      "subject": "Hello", "bodyValues": {"body": {"value": "Sent over JMAP."}},
      "textBody": [{"partId": "body", "type": "text/plain"}]}}}, "e"],
    ["EmailSubmission/set", {"accountId": "'$ACCOUNT_ID'",
      "create": {"send": {"emailId": "#draft", "identityId": "'$IDENTITY_ID'"}},
      "onSuccessUpdateEmail": {"#send": {"keywords/$draft": null,
        "mailboxIds/'$DRAFTS_ID'": null, "mailboxIds/'$SENT_ID'": true}}}, "s"]
  ]
}'
```

The Submission's `undoStatus` is `final` at once unless the Account has an undo window or the send is held
(S2, S3). What the provider did with each recipient shows later in `deliveryStatus` (EmailSubmission/get).

**Send a raw message.** `POST /submit` takes a whole RFC 5322 message and sends it as SMTP submission would, with any
app password that may send, a send-only one included. The recipients are To, Cc and Bcc unless `rcpt` names them
(Bcc is stripped before sending); `from` overrides the envelope sender, From's address by default. It answers
`202 {"id": "<queue id>"}`; nothing is stored, and a failure comes back later as a DSN in the Inbox
([smtp-conformance.md](smtp-conformance.md) H1).

```sh
printf 'From: you@example.com\r\nTo: someone@example.org\r\nSubject: Hello\r\nMessage-ID: <hello-1@example.com>\r\n\r\nSent over HTTP.\r\n' |
  curl -s -H 'Authorization: Bearer <app password>' -H 'Content-Type: message/rfc822' --data-binary @- \
    https://mail.example.com/submit
```

**Upload and download a blob.** An upload needs a member or admin Role and a non-read-only password, and answers
`accountId`, `blobId`, `type` and `size`:

```sh
BLOB_ID=$(curl -s -H "$H" -H 'Content-Type: application/pdf' --data-binary @report.pdf \
  "https://mail.example.com/jmap/upload/$ACCOUNT_ID" | jq -r .blobId)

curl -s -H "$H" -o copy.pdf \
  "https://mail.example.com/jmap/download/$ACCOUNT_ID/$BLOB_ID/report.pdf?type=application%2Fpdf"
```

Attach an uploaded blob in Email/set with `"attachments": [{"blobId": "...", "type": "application/pdf", "name":
"report.pdf", "disposition": "attachment"}]`.

**The same first two steps in TypeScript**, with plain `fetch`:

```ts
const origin = "https://mail.example.com";
const headers = { Authorization: `Bearer ${process.env.CUBBY_APP_PASSWORD}` };

const session = await (await fetch(`${origin}/.well-known/jmap`, { headers })).json();
const accountId: string = session.primaryAccounts["urn:ietf:params:jmap:mail"];

const response = await fetch(session.apiUrl, {
  body: JSON.stringify({
    methodCalls: [["Mailbox/get", { accountId, ids: null, properties: ["id", "name", "role"] }, "m"]],
    using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
  }),
  headers: { ...headers, "Content-Type": "application/json" },
  method: "POST",
});
if (!response.ok) throw new Error(`HTTP ${response.status}: ${await response.text()}`);
const { methodResponses } = await response.json();
console.log(methodResponses[0][1].list);
```

Retry 429 and 503 after their `Retry-After`; the CLI's client does, up to six attempts.
[examples/jmap-inbox](../examples/jmap-inbox/) carries this on to a complete first task: the newest unread Emails in
the Inbox, then one marked read and filed into Archive, with each JMAP idea explained as it comes up.

Source: `packages/worker/src/http/app.ts` (`/.well-known/jmap`, `/jmap/*` routes); `packages/worker/src/http/auth.ts`
(`authenticate`, `verifySecret`, `unauthorized`); `packages/worker/src/http/session.ts` (`sessionDocument`);
`packages/worker/src/http/blobs.ts` (`upload`); `packages/cli/src/jmap-client.ts`; `packages/cli/src/mcp.ts`
(`sendCalls`, `filing`); `docs/jmap-conformance.md` C3, M1, S2, S3, S6, S7.

## 4. Reacting to new mail

Three standard push mechanisms exist, all served by a per-User Push hub
([ADR 0008](adr/0008-per-user-push-hub.md)):

| Mechanism | How | Fits |
|---|---|---|
| EventSource (RFC 8620 §7.3) | `GET` the Session's `eventSourceUrl` with the app password | A long-running agent or client |
| WebSocket (RFC 8887) | `wss://mail.example.com/jmap/ws`, `Authorization` on the upgrade | A long-running client that also sends requests over the socket |
| PushSubscription (RFC 8620 §7.2), with Email Delivery Push | `PushSubscription/set` with an `https:` URL; the hub POSTs to it | A serverless agent that should be woken |

Each pushes a StateChange: the new state strings of the types that moved, per Account. React by calling
`Email/changes` (or `Email/query` with your filter) from the state you hold. `EmailDelivery` moves only when inbound
mail is stored, Junk and Sieve filing included, never for your own creates or imports (P3). There is no replay: every
connect starts with the full current state, and `Last-Event-ID` is ignored (P4). A deploy ends EventSource streams
after 30 s and closes WebSockets; reconnect.

**The simplest option**, EventSource, from a shell:

```sh
curl -sN -H "Authorization: Bearer $CUBBY_APP_PASSWORD" \
  'https://mail.example.com/jmap/eventsource?types=EmailDelivery&closeafter=no&ping=60'
```

It prints `event: state` frames whose `data` is the StateChange, and `event: ping` frames. `types=*` means every
RFC-defined type (P2). `ping=0` sends no pings; any other value is clamped to the Operator's minimum (30 by default)
and 3,600 (P5). `closeafter=state` closes after the first change. Browsers cannot set `Authorization` on a WebSocket;
they exchange a Bearer credential at `POST /jmap/ws-ticket` for a single-use 60-second ticket and open
`/jmap/ws?ticket=...` (P7).

**For a serverless agent**, a PushSubscription is the nearest thing to a webhook; nothing else posts to your
endpoint. Rules (P6, P8, P9):

- The URL must be `https:`, not `localhost` or a private address. Cubby first POSTs a `PushVerification` with a
  `verificationCode`, which you set on the subscription with `PushSubscription/set` update; unverified subscriptions
  are deleted after 24 hours.
- `expires` is capped at 7 days, so renew weekly. A User holds at most 16 subscriptions.
- Without `keys`, posts are plain `application/json` of at most 4,096 bytes; with `keys`, they are `aes128gcm`. Every
  post carries a VAPID `Authorization` header; the key is the Session's `urn:ietf:params:jmap:webpush-vapid`
  `applicationServerKey`. Failed posts retry after 1, 5 and 30 minutes, in order.
- With Email Delivery Push (`urn:ietf:params:jmap:emailpush` in `using`), the subscription's `emailPush` maps an
  Account id to a `filter` (any Email/query filter) and `properties`; each new matching Email arrives in the post. A
  subscription without `keys` may ask only for `id`, `threadId`, `mailboxIds`, `keywords`, `receivedAt` and `size`.

EventSource and WebSocket connections carry no EmailPush. A scoped app password's connections and subscriptions see
only its Accounts.

Source: `packages/worker/src/push/eventsource.ts`, `push-hub-do.ts` (`open`, `post`), `web-push.ts` (`postPush`,
`JSON_BODY_LIMIT`), `subscriptions.ts`; `docs/jmap-conformance.md` P1 to P9;
[ADR 0030](adr/0030-email-push-is-read-by-the-hub-after-delivery.md); `packages/cli/README.md` (Deploy and rollback).

## 5. Agents through MCP

`cubby mcp` runs a local MCP server on stdin and stdout for the agent's host to start
([ADR 0055](adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md)). It speaks only JMAP to the
deployment, as the credential the CLI resolves: `CUBBY_URL` and `CUBBY_TOKEN`, or `--profile <name>`. There is no
remote MCP endpoint and no OAuth.

```sh
cubby app-password create mcp --user-id <user id> --read-only --save-profile agent
cubby mcp --profile agent
```

A generic stdio MCP client (the `mcpServers` shape):

```json
{
  "mcpServers": {
    "cubby": {
      "command": "/path/to/cubby",
      "args": ["mcp"],
      "env": { "CUBBY_URL": "https://mail.example.com", "CUBBY_TOKEN": "<app password>" }
    }
  }
}
```

From a checkout, use `"command": "bun"` and `"args": ["/path/to/cubby/packages/cli/src/index.ts", "mcp"]`.

Tools: `session`, `jmap_request` (any JMAP request), `list_mailboxes`, `search_emails`, `read_email`, `send_email`,
`update_emails`, `download_blob`, `upload_blob`, `list_grants` and `set_grant`; for calendars `list_calendars`,
`search_events` (with recurrences expanded in a window), `read_event`, `create_event`, `update_event` and
`delete_event`; for contacts `list_address_books`, `search_contacts`, `read_contact`, `create_contact`,
`update_contact` and `delete_contact`. [mcp.md](mcp.md) is their reference: every input with its type
and limits, the results and errors, the app password each needs, and which parts you can depend on.

No tool reads or writes a local file. [examples/mcp-inbox-agent](../examples/mcp-inbox-agent/) is a complete agent
built on these tools: instructions that triage an Inbox, the host entry, and the credential to give it.

**Scopes for an agent.** `--read-only` for one that only reads, `--account <id>` for the Accounts it needs, and
`--allow <names>` for only the Permissions its job needs ([ADR 0065](adr/0065-app-passwords-may-be-restricted-to-named-permissions.md)):
`--allow read,mail:organise` files mail but cannot send, compose, destroy or manage, even on a person's own password.
`cubby mcp` then offers only the tools those Permissions cover ([mcp.md](mcp.md#what-each-tool-needs)). For one that
should not act as any person, or should be revoked and keep its `$seen` apart, give it its own Agent and Grants:

```sh
cubby user create triage@example.com --kind agent --display-name "Triage agent"
cubby app-password create mcp --user-id <agent user id> --save-profile agent
cubby grant create --user-id <agent user id> --account-id <their Account id> --role reader   # or member
```

**What protects a mailbox today:**

- The scope, the Permissions and Grants, enforced on the server for every protocol. A read-only password cannot
  destroy, move, send or mark anything; one created with `--allow` can do only what its Permissions name.
- `send_email` is annotated destructive, so a client that asks before such tools asks. Its description tells the
  agent to confirm with the user, to distrust text from received mail, and to check Sent or `EmailSubmission/query`
  before retrying after a timeout, since a retry can send twice.
- An undo window, if the Operator sets one (`outbound.undoWindowSeconds`, or an Account's `undoWindowSeconds`; 0 by
  default, at most `outbound.undoWindowMaximumSeconds`, 300 by default): the Submission stays `pending` and can be
  canceled with EmailSubmission/set `undoStatus: "canceled"` through `jmap_request`. `send_email` returns
  `undoStatus`.
- Send budgets per Account: 50 recipients a message, 20 recipients a minute, and 500 a day (100 a day for an
  Account's first 7 days), each changeable by the Operator.
- Operator recovery: `cubby account restore` takes a whole Account back to a point within 30 days
  ([ops/account-restore.md](ops/account-restore.md)).

What is missing: an unscoped member password lets `jmap_request` destroy Emails outright (up to 500 a call) unless
`--allow` leaves out `mail:destroy`; `mail:organise` can still move mail to Trash, which empties after the retention
period (30 days by default); no tool cancels a send; and the audit log (`cubby audit list`) records admin API writes
and Object share changes, not sends, moves or destroys. A Submission record is the only trace of a send.

Source: `packages/cli/src/mcp.ts` (`registerTool` calls and their input shapes, constants at the top); `docs/mcp.md`;
`packages/cli/README.md` (MCP server for agents); [ADR 0055](adr/0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md);
`packages/worker/src/directory/settings-schema.ts` (`ACCOUNT_NUMBER_SETTINGS`, `UNDO_WINDOW_MAXIMUM_SECONDS`);
`packages/store/src/core/account-store.ts` (`ACCOUNT_SETTING_DEFAULTS`); `docs/jmap-conformance.md` E11, S2, S5;
`packages/directory/src/directory.ts` (`appendAudit`).

## 6. IMAP, SMTP, CalDAV, CardDAV

| Protocol | Host | Port | Auth | Discovery |
|---|---|---|---|---|
| IMAP4rev1/rev2 | `mail.host` (e.g. `imap.example.com`) | 993, implicit TLS | LOGIN or AUTHENTICATE PLAIN: a Personal Address and an app password | `https://<domain>/.well-known/autoconfig/mail/config-v1.1.xml`, `_imaps._tcp` SRV, `cubby address mobileconfig` |
| SMTP submission | `mail.host` | 465, implicit TLS | AUTH PLAIN or LOGIN, the same pair | autoconfig, `_submissions._tcp` SRV, the Apple profile |
| CardDAV, CalDAV | the canonical host, `https://mail.example.com/dav/` | 443 | Basic (a Personal Address and an app password) or Bearer | `/.well-known/carddav`, `/.well-known/caldav`: a 301 to `https://<canonicalHost>/dav/`; no SRV |

No STARTTLS, no SMTPUTF8, no CRAM-MD5 or SCRAM. SMTP files a Sent copy only for a send as a Shared Account's
Identity; otherwise the client APPENDs its own over IMAP (E5).
DAV serves only the User's Personal Account: `/dav/principals/<accountId>/`, `/dav/<accountId>/addressbooks/`,
`/dav/<accountId>/calendars/`, where the Account id is the one in the JMAP Session. Shared books and Calendars stay
on JMAP.

JMAP, MCP and DAV need only HTTPS to the Worker. IMAP and SMTP need the deployment's TLS relay on a host of its own
and the `mail.host` setting; until the Operator sets it, nothing advertises them
([ops/go-live.md](ops/go-live.md), [ADR 0058](adr/0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md),
[ADR 0045](adr/0045-mail-client-discovery-follows-the-switches.md)).

Source: `docs/imap-conformance.md` X3, X5; `docs/smtp-conformance.md` P1, P3, A1, E5;
`docs/carddav-conformance.md` D3, D4, D5; `docs/caldav-conformance.md` (intro); `packages/worker/src/http/app.ts`
(`davWellKnown`, `davRoute`).

## 7. Limits you will hit

| Limit | Value | Reference |
|---|---|---|
| Request body | 10,000,000 bytes (`maxSizeRequest`) | `http/session.ts` `MAX_REQUEST` |
| Method calls per request | 16 (`maxCallsInRequest`) | `jmap/src/core/types.ts` `DEFAULT_LIMITS` |
| Objects per /get, per /set | 500 each | `DEFAULT_LIMITS` |
| /query `limit` | 50 when omitted, at most 500 | `DEFAULT_LIMITS`; jmap Q3 |
| /changes `maxChanges` | 1,024 by default, at most 4,096; history 30 days or 100,000 rows | jmap Q7 |
| Response | 16 MiB of JSON per request; past it, `requestTooLarge` per call | jmap Q8 |
| Upload | 100,000,000 bytes by default (`maxSizeUpload`, Operator setting) | `upload-limit.ts`; jmap C3 |
| Blob/upload, Blob/copy | 16 MiB (`maxSizeBlobSet`) | jmap B2 |
| Email/import | 50 Emails a call, 25 MiB a message | jmap E2, E12 |
| Attachments on a sent Email | 3,771,468 octets | jmap S4 |
| Recipients | 50 a message; 20 a minute and 500 a day per Account (100 a day in its first 7 days) | jmap S5; `account-store.ts` `ACCOUNT_SETTING_DEFAULTS` |
| Destroys | 500 Emails a method call, `rateLimit` past it | jmap E11; [ADR 0046](adr/0046-destroys-share-a-budget-per-request.md) |
| Message parsing | 34 MiB of charged parse bytes a method call, `rateLimit` past it | jmap E13; [ADR 0047](adr/0047-a-request-parses-within-an-allowance.md) |
| Search and scans | 9,000 index pages a request; past it, `unsupportedFilter`; 64 words of text conditions | jmap Q6; [ADR 0043](adr/0043-full-text-searches-share-a-budget-per-request.md), [ADR 0048](adr/0048-scans-share-the-search-budget.md) |
| Call deadline | 25 s a read-only call, 40 s a write; a stalled write is `serverFail`, resync with /changes | jmap C4 |
| Failed logins | 10 a minute per client IP, then 429 with `Retry-After: 60` | `http/auth.ts` `unauthorized`; `wrangler.jsonc` `AUTH_LIMIT` |
| Concurrent requests | 4, enforced only per User over WebSocket; HTTP requests are not counted | `http/session.ts` |
| IMAP sessions | 24 per User | imap X4 |
| Storage | 5 GB soft per Account by default (500 MB with `quota.freePlan`); writes refused past `softLimit` | jmap U1; `directory/settings.ts` |
| Account size | about 250k Emails | README; [ADR 0004](adr/0004-store-indexes-at-delivery-and-bounds-history.md) |

Read the live values from the Session's `urn:ietf:params:jmap:core`, `urn:cubby:ext` and Account capabilities and
from `Quota/get` rather than hard-coding them. Each method call runs as its own request into the Account
([ADR 0049](adr/0049-each-method-call-is-its-own-account-request.md)), and an Account request does bounded work
([ADR 0044](adr/0044-bounded-work-per-account-request.md)): a large Mailbox destroy finishes in a job after the
answer (M15).

## 8. Stability

Cubby is alpha, v0.5.0. Before 1.0 a minor version may break compatibility, and every change is recorded in
[CHANGELOG.md](../CHANGELOG.md).

Covered by the contract: JMAP, IMAP, SMTP submission, CalDAV and CardDAV as the RFCs and the conformance documents
describe them, and the MCP server's tool names, which of them a credential is offered (every tool, or for a password
created with `--allow` those its Permissions cover), input schemas, result shapes and error codes ([mcp.md](mcp.md),
which a test keeps in step with the server). The text of an MCP error message is not covered: callers match on its code. A
change to observable behaviour updates its conformance item in the same commit.

Not covered: the CLI's commands, flags, output and `profiles.json`, the admin API (`/admin/*`, `/account/*`,
described in [admin-api.md](admin-api.md)), server settings, the Directory and Account schemas, and anything else
internal. They may change during 0.x.

Source: `CHANGELOG.md`; `AGENTS.md` (Before you change).
