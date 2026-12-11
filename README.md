# Cubby

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/somus/cubby)

Cubby is a mail, contacts and calendar server that runs in your own Cloudflare account, built for people and their
agents to build on. It speaks the standard protocols (JMAP, IMAP, SMTP submission, CalDAV, CardDAV) and ships an MCP
server, so a mail client, a script or an agent can work with a mailbox you own without a machine to run.

Standard clients connect to it, such as Apple Mail, Thunderbird and the iOS and macOS Calendar and Contacts apps;
[docs/clients.md](docs/clients.md) has the settings and what has been checked for each. There is no bundled client
app. What you put on top is up to you: your everyday mail, a client of your own, or an agent that sorts your inbox.

One Operator deploys Cubby for themselves, a family or a small team, on any number of domains. Each Account's state is
one Durable Object holding a SQLite database, raw messages live in R2, mail arrives through Email Routing and leaves
through Email Sending.

## Status

Cubby is **alpha**, at version 0.1. The maintainer runs it for their own mail. Expect breaking changes between 0.x
releases.

The protocols are the contract: JMAP, IMAP, SMTP submission, CalDAV, CardDAV and the MCP server's tool names,
schemas, result shapes and error codes are what you build against, and changes to them are announced in
[CHANGELOG.md](CHANGELOG.md). The CLI's flags, the configuration, the stored schemas and everything inside
`packages/` may change without notice during 0.x.

What works today:

| Area | State |
|---|---|
| JMAP | Core, Mail, Submission, MDN, VacationResponse, Sieve, Quotas, Blob, Contacts, Calendars, Principals, push and Email Delivery Push ([conformance](docs/jmap-conformance.md)) |
| IMAP | IMAP4rev1 and IMAP4rev2 on port 993 ([conformance](docs/imap-conformance.md)) |
| SMTP submission | Port 465 with implicit TLS; no 587 ([conformance](docs/smtp-conformance.md)) |
| CalDAV and CardDAV | A User's own Calendars and Address books, with server-side scheduling and free/busy; no shared collections, no VTODO ([CalDAV](docs/caldav-conformance.md), [CardDAV](docs/carddav-conformance.md)) |
| Agents | `cubby mcp`, a local MCP server over JMAP, with app passwords scoped to Accounts and restricted to named Permissions, such as filing mail without sending ([building](docs/building.md)) |
| Filtering | Sieve scripts, vacation replies, Bayes spam scoring trained from the User's own labels |
| Sharing | Shared Accounts, grants to another User's Account, and shares of single Mailboxes, Calendars and Address books |
| Moving in and out | IMAP pull import, mbox and Maildir import with Gmail label mapping, export, contacts import |
| Operations | The `cubby` CLI: domains, users, backups, restores, account moves, a health check (`doctor`) |

IMAP and SMTP need a TCP port, which a Worker cannot open to the public by itself. They reach the Worker through a
small TLS relay on a host you run ([docs/ops/go-live.md](docs/ops/go-live.md)) or through Cloudflare Spectrum on an
Enterprise plan ([docs/ops/spectrum.md](docs/ops/spectrum.md), not yet verified on a live zone). JMAP, CalDAV, CardDAV
and MCP need only HTTPS.

The Deploy button is new in 0.1. Its form, build and first deploy have been run on the public repository; the setup
steps after it have been run only from a checkout, which is how the maintainer's deployments were set up.
[docs/install.md](docs/install.md) marks each unverified step and describes both paths. You need the Workers Paid plan and a domain on Cloudflare.

## Goals

1. **A foundation to build on.** Someone can build a mail client or an agent on Cubby using only the published
   protocols and documents, without reading the source, on a deployment they stood up in minutes.
2. **Mail you own, with nothing to run.** A complete mail, contacts and calendar server for one person, a family or
   a small team in their own Cloudflare account, at a cost close to nothing for a personal mailbox.
3. **Standards first.** Every protocol is implemented faithfully and every departure is written down, item by item,
   in the conformance documents. Any standard client or library works; there is no SDK and no client app, on purpose.
4. **Safe to hand to an agent.** Agents are first-class users of a mailbox: credentials scoped to what the agent
   needs, sends that can be held or undone, a record of what was done, and a way to react to new mail.
5. **Every route does everything.** Each core function can be performed over JMAP, IMAP, the CLI and MCP.
   [docs/parity.md](docs/parity.md) is the measure, cell by cell.
6. **Shared mailboxes are first class.** A team address works as well as a personal one, on every protocol and for
   the people who use it, not only for the Operator who set it up.
7. **Bounded, counted work.** Every request, alarm and migration does a bounded amount of work, and performance is
   pinned by counting it, never by timing it.

Goals 4 to 6 are not met yet. The gaps are listed in [docs/parity.md](docs/parity.md) and
[docs/building.md](docs/building.md), and they make up most of the roadmap.

## Roadmap

In progress:

- **CalDAV and CardDAV depth.** Scheduling and free/busy against Apple's Calendar are the current work; shared
  collections come after.
- **A simpler install.** Running the whole Deploy button path, setup included, on a fresh account, and a guided
  `cubby setup` that looks up what the Operator copies by hand today.

Planned, roughly in order:

- **Public IMAP and SMTP without a host to run.** Verifying the Spectrum path on a live zone.
- **Shared mailboxes.** Creating a Shared Account and managing who reaches it from JMAP and MCP, an Identity from the
  start, replies over SMTP filed in the shared Sent, shared Calendars and Address books over CalDAV and CardDAV.
- **Route parity.** Mail operations in the CLI (it administers today and reads no mail), typed MCP tools in place of
  the raw `jmap_request` tool for Sieve, vacation, Object shares and drafts, Sieve for IMAP clients.
- **Any JMAP server.** The MCP server and the CLI's mail commands work against any JMAP server, not only Cubby,
  with Cubby's extensions used where a server offers them.
- **Agent safety.** The audit log recording sends, moves and destroys, an undo for a send through MCP, a plain webhook
  for new mail, a remote MCP endpoint.
- **For builders.** The admin HTTP API inside the contract: [docs/admin-api.md](docs/admin-api.md) describes it,
  but it is not yet promised. The MCP tools' contract ([docs/mcp.md](docs/mcp.md)), a first JMAP script
  ([examples/jmap-inbox](examples/jmap-inbox/)) and an inbox triage agent
  ([examples/mcp-inbox-agent](examples/mcp-inbox-agent/)) exist.
- **Capacity.** An Account holds about 250,000 Emails today; a search index that keeps body text in R2 raises that
  (ADR 0004).

Not planned:

- A mail client app, web or mobile.
- An SDK. Use any standard client library; [docs/building.md](docs/building.md) shows a first request without one,
  and [examples/jmap-inbox](examples/jmap-inbox/) a first task.
- Hosted Cubby for unrelated customers: billing, abuse handling, isolation beyond one Operator.
- A second outbound provider such as Amazon SES.
- A plugin system. The protocols are the extension surface.
- An IMAP backend for the MCP server or the CLI. They speak JMAP; mail on another IMAP server comes in through the
  import.
- A learned spam signal from embeddings, or semantic search.

## Start here

| You want to | Read |
|---|---|
| Deploy Cubby | [docs/install.md](docs/install.md) |
| Connect a mail, calendar or contacts client | [docs/clients.md](docs/clients.md) |
| Build a client or an agent | [docs/building.md](docs/building.md) |
| Give an agent a mailbox over MCP | [docs/mcp.md](docs/mcp.md) |
| Administer a deployment over HTTP | [docs/admin-api.md](docs/admin-api.md) |
| See what each route can do | [docs/parity.md](docs/parity.md) |
| Upgrade a deployment | [docs/upgrading.md](docs/upgrading.md) |
| Run a deployment day to day | [docs/ops/](docs/ops/) |
| Change the code | [CONTRIBUTING.md](CONTRIBUTING.md) |
| Report a vulnerability | [SECURITY.md](SECURITY.md) |

[docs/README.md](docs/README.md) indexes everything else.

## How it is put together

Bun is the toolchain, never the runtime: the server runs on Workers, and the CLI compiles to one binary with
`bun build --compile`. The repository is a Bun workspace. Protocol and domain packages are pure and run under Node in
tests; only `worker` knows about Cloudflare.

| Package | What it is |
|---|---|
| `worker` | The Worker: the fetch, email, queue and scheduled handlers, and the Directory, Account and PushHub Durable Objects |
| `store` | The Account store: the SQLite schema and the synchronous operations of one Account |
| `directory` | The Directory store: Users, Accounts, Domains, Addresses, Grants and credentials |
| `sql` | The synchronous SQL seam both stores run on |
| `jmap` | The JMAP method layer for one Account |
| `imap`, `smtp`, `dav` | Wire formats: parsers and serializers for IMAP, SMTP submission, CalDAV and CardDAV |
| `mime` | MIME parsing and assembly |
| `calendar`, `vcard` | JSCalendar with recurrence, time zones and iCalendar; vCard to and from JSContact |
| `sieve`, `spam` | The Sieve interpreter; spam scoring for inbound mail |
| `cli` | The `cubby` command-line tool and the MCP server |
| `relay` | The TLS relay for public IMAP and SMTP |
| `conformance` | Protocol test suites and real clients run against a deployment |
| `model`, `result` | Shared types and constants; tagged errors and Result helpers |

Where each kind of fact lives:

| Kind | Where |
|---|---|
| Decisions and their reasons | [docs/adr/](docs/adr/README.md) |
| Domain terms | [CONTEXT.md](CONTEXT.md) |
| Departures from a protocol, and why a conformance check fails | `docs/<protocol>-conformance.md` |
| Operator runbooks | [docs/ops/](docs/ops/) |
| Manual client checks before a release | [docs/checklists/](docs/checklists/) |
| The checks, performance budgets and rules for changing the code | [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md) |
| A package's caller contract and policies | `packages/<name>/README.md`, where one exists |
| Platform facts learned by experiment | a comment beside the constant or code they explain |

## Known gaps

Where Cubby departs from a protocol or narrows it, the conformance documents say so, item by item, and
[docs/parity.md](docs/parity.md) lists what each route cannot do. The gaps below are in neither.

- Capacity is about 250,000 Emails per Account: `fts_docs` keeps body text whole beside the FTS index; a contentless
  FTS5 table with snippets read from R2 would raise it, and needs its own design (ADR 0004).
- The inbound RBL `554` and "neither SPF nor DKIM passes" rejections are from Cloudflare's documentation, never
  reproduced.
- The Account calls the Directory through a plain stub, outside the hedged call policy (`http/rpc-call.ts`), so a
  lost call waits for the transport.
- `doctor` shows where each Account's object runs, not where the Directory runs.
- `MAIL_REPLICA` holds only objects the blob delete removed in the last 7 days (ADR 0041), for `blob verify` to
  restore; it is not a second copy of the mail.
- The macOS release binaries are unsigned.

## Licence

[MIT](LICENSE).
