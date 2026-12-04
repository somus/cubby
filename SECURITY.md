# Security

## Reporting a vulnerability

Report it privately through GitHub: on the repository's **Security** tab choose **Report a vulnerability**
(<https://github.com/somus/cubby/security/advisories/new>). Do not open a public issue or pull request.

Say what is affected, how to reproduce it, and what an attacker gains. A report that concerns one deployment only
(a leaked token, a misconfigured Access application) belongs with that deployment's Operator, not here.

Cubby is maintained by one person in their spare time. Expect an acknowledgement within a week. A confirmed
vulnerability is fixed in a new release and described in its advisory and in `CHANGELOG.md`, with credit to the
reporter unless they ask otherwise.

## Supported versions

Only the latest 0.x release receives fixes. Cubby is alpha.

## What is in scope

- The Worker and its Durable Objects: authentication, authorisation between Users and Accounts, grants and shares,
  the admin API, the parsers that read untrusted input (MIME, IMAP, SMTP, CalDAV, CardDAV, vCard, iCalendar, Sieve).
- The TLS relay (`packages/relay`).
- The `cubby` CLI and its MCP server.
- The release workflow and the published binaries.

Decisions that shape the threat model are recorded as ADRs: human login through Cloudflare Access (0006),
cross-site writes without cookies (0014), app passwords with a fixed scope (0056), and the relay that carries public
IMAP and SMTP (0058).

## Out of scope

- Cloudflare's own products. Report those to Cloudflare.
- Denial of service that needs an authenticated User of the same deployment; the bounds on a request's work are
  described in ADRs 0044 and 0047, and a way around them is in scope.
