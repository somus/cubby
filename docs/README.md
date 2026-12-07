# Cubby documentation

Every document in the repository, grouped by who reads it. The root [README](../README.md) says what Cubby is and
where it is going.

## Operators

Running a deployment for yourself, a family or a small team.

- [install.md](install.md): how do I deploy Cubby, with the Deploy button or from a checkout?
- [clients.md](clients.md): which settings does each mail, calendar and contacts client need, and what does it find
  by itself?
- [upgrading.md](upgrading.md): how do I move a deployment to a new release, and what can I roll back?
- [packages/cli/README.md](../packages/cli/README.md): what does each `cubby` command do, including deploy, rollback,
  doctor, app passwords, the relay and the MCP server?

Runbooks in [ops/](ops/):

- [go-live.md](ops/go-live.md): how do I put public IMAP (993) and SMTP submission (465) live through the TLS relay?
- [spectrum.md](ops/spectrum.md): how do I serve IMAP and SMTP through Cloudflare Spectrum instead of a relay?
- [relay-hosting.md](ops/relay-hosting.md): where can the relay run, and what does each host cost?
- [imap.md](ops/imap.md): which secrets and switches turn IMAP and SMTP on, and what is `mail.host`?
- [test-deployment.md](ops/test-deployment.md): how do I set up, redeploy and tear down a second deployment for
  testing?
- [inventory-template.md](ops/inventory-template.md): what should I record about a deployment, outside the repository?
- [send-events.md](ops/send-events.md): how do Email Sending's events reach Cubby, and what depends on them?
- [account-move.md](ops/account-move.md): how do I move an Account to another region?
- [account-restore.md](ops/account-restore.md): how do I restore an Account from a backup or to a point in time?
- [account-migration-stuck.md](ops/account-migration-stuck.md): what do I do when `accountMigrationStuck` fires?
- [blob-bytes-missing.md](ops/blob-bytes-missing.md): what do I do when `blobBytesMissing` fires?
- [bucket-move.md](ops/bucket-move.md): how do I move the mail bucket to another R2 location?
- [directory-restore.md](ops/directory-restore.md): how do I rehearse a Directory restore from a nightly dump?
- [directory-switch.md](ops/directory-switch.md): how do I move the live Directory to a new object without losing a
  write?

## Builders

Writing a client, a script or an agent against a deployment.

- [building.md](building.md): how do I authenticate, make a first JMAP request, react to new mail and use MCP, and
  which limits will I hit?
- [mcp.md](mcp.md): what does each MCP tool take and return, which app password does it need, and what can I depend
  on?
- [admin-api.md](admin-api.md): which admin HTTP routes are there, who may call each, and what do they take and
  return?
- [examples/jmap-inbox](../examples/jmap-inbox/): what does a first complete JMAP task look like with `fetch` alone?
- [examples/mcp-inbox-agent](../examples/mcp-inbox-agent/): what do an agent's instructions, MCP host config and
  credential look like for triaging an inbox safely?
- [parity.md](parity.md): what can each route (JMAP, IMAP and SMTP, DAV, CLI, MCP) do, and what do shared mailboxes
  lack?
- [jmap-conformance.md](jmap-conformance.md): where does Cubby's JMAP depart from or narrow the RFCs?
- [imap-conformance.md](imap-conformance.md): where does Cubby's IMAP depart from IMAP4rev1 and IMAP4rev2?
- [smtp-conformance.md](smtp-conformance.md): where does SMTP submission depart from the RFCs?
- [caldav-conformance.md](caldav-conformance.md): where does CalDAV, the iCalendar mapping included, depart from the
  RFCs?
- [carddav-conformance.md](carddav-conformance.md): where does CardDAV, the vCard mapping included, depart from the
  RFCs?
- [CHANGELOG.md](../CHANGELOG.md): what changed in each release?

## Contributors

Changing the code.

- [CONTRIBUTING.md](../CONTRIBUTING.md): how do I set up, which checks must pass, and what does a change carry with
  it?
- [AGENTS.md](../AGENTS.md): which files are hot paths, what must I read before touching memberships, migrations or
  delivery, and where does each kind of fact live?
- [CONTEXT.md](../CONTEXT.md): what does each domain term (User, Account, Grant, Address, Domain) mean?
- [adr/README.md](adr/README.md): which decisions were made, and why?
- [checklists/](checklists/): which client checks are run by hand before a release?
- [SECURITY.md](../SECURITY.md): how do I report a vulnerability, and what is in scope?
- Third-party notices for [calendar](../packages/calendar/THIRD_PARTY_NOTICES.md) and
  [spam](../packages/spam/THIRD_PARTY_NOTICES.md): which bundled material carries another licence?

Package READMEs, for a package's caller contract and policies:
[calendar](../packages/calendar/README.md), [cli](../packages/cli/README.md),
[conformance](../packages/conformance/README.md), [dav](../packages/dav/README.md),
[imap](../packages/imap/README.md), [jmap](../packages/jmap/README.md), [mime](../packages/mime/README.md),
[relay](../packages/relay/README.md), [sieve](../packages/sieve/README.md), [smtp](../packages/smtp/README.md),
[spam](../packages/spam/README.md), [store](../packages/store/README.md), [vcard](../packages/vcard/README.md) and
[worker](../packages/worker/README.md). `directory`, `model`, `result` and `sql` have none.
