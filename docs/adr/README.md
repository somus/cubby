# Architecture decision records

An ADR here records one decision with a trade-off: the context, what was decided, what was rejected and why, and the
consequences. Write one, numbered next, when a change makes such a choice.

Other facts go elsewhere (`AGENTS.md`, "Where each kind of fact lives"):

- a domain term belongs in `CONTEXT.md`;
- an operator procedure belongs in `docs/ops/`;
- a departure from a protocol belongs in its conformance document.

An ADR is not rewritten when a later one changes it:

- the later ADR says what it amends or supersedes;
- the earlier one gains a dated pointer beside the statement that no longer holds;
- the status line under each title names both.

## Accounts, access and the Directory

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](0001-account-access-model.md) | Access is a per-Account Role, and keywords are shared | Partly superseded by ADR 0024 and ADR 0031, amended by ADR 0070 |
| [0002](0002-single-directory-durable-object.md) | The Directory is one Durable Object, read through a short isolate cache | Accepted |
| [0006](0006-human-login-through-cloudflare-access.md) | Humans log in only through Cloudflare Access; machines use app passwords | Accepted |
| [0007](0007-state-strings-carry-an-epoch.md) | State strings carry a restore epoch in front of the change id | Accepted |
| [0013](0013-durable-object-placement.md) | Account objects are placed by their first use and moved by copy, never pre-created | Accepted |
| [0014](0014-cross-site-writes-without-cookies.md) | Cross-site writes are refused by body type, Origin and Fetch Metadata, although no credential is a cookie | Accepted |
| [0056](0056-app-passwords-carry-a-fixed-scope.md) | An app password may carry a fixed scope that only takes rights away | Accepted, amended by ADR 0065 and ADR 0072 |
| [0065](0065-app-passwords-may-be-restricted-to-named-permissions.md) | An app password may be restricted to named Permissions, enforced route by route | Accepted, amended by ADR 0066 |
| [0066](0066-a-send-only-password-may-submit-a-raw-message-over-http.md) | A send-only app password may submit a raw message over HTTP, through SMTP submission's path | Accepted, amended by ADR 0068 |
| [0059](0059-a-personal-account-starts-with-its-owners-identity.md) | A Personal Account starts with its owner's Identity, made at its first use | Accepted, amended by ADR 0067 |
| [0067](0067-a-shared-accounts-first-address-makes-its-first-identity.md) | A Shared Account's first Address makes its first Identity, decided in the Account | Accepted |
| [0070](0070-an-accounts-admins-manage-its-addresses.md) | An Account's admins add, move and remove its Addresses, on the Operator's Domains | Accepted |

## Storage and blobs

| ADR | Decision | Status |
| --- | --- | --- |
| [0003](0003-per-account-blob-prefix-and-refcount.md) | Blobs live under a per-Account prefix and die by refcount with a grace period | Accepted, amended by ADR 0039 |
| [0004](0004-store-indexes-at-delivery-and-bounds-history.md) | The store indexes text at delivery and bounds its history | Partly superseded by ADR 0011 |
| [0005](0005-inbound-commit-point-is-r2.md) | Inbound mail is accepted once its bytes are in R2, and delivered to the Account synchronously | Accepted |
| [0010](0010-result-type-at-boundaries-no-effect.md) | Protocol errors are Results at the boundaries; platform faults throw; no Effect | Accepted |
| [0011](0011-no-stored-all-mail-mailbox.md) | There is no stored All Mail Mailbox | Accepted |
| [0015](0015-per-user-mailbox-state-and-buffered-limits.md) | `isSubscribed` and the Mailbox state are per User; blobs held whole are capped at 16 MiB | Accepted |
| [0029](0029-thread-counts-kept-per-pair.md) | Thread counts are kept per (Mailbox, Thread) pair, not recounted | Accepted |
| [0039](0039-a-blob-delete-past-its-deadline-is-in-doubt.md) | A blob delete past its deadline is in doubt: its hash is checked later and restored from the replica | Accepted |
| [0041](0041-the-replica-is-written-by-the-blob-delete.md) | The replica is written by the blob delete: copy on delete, expire after 7 days | Accepted |

## Mail over JMAP

| ADR | Decision | Status |
| --- | --- | --- |
| [0008](0008-per-user-push-hub.md) | Push connections live in a per-User hub, not in the Account store | Accepted |
| [0009](0009-outbound-is-a-job-with-our-own-message-id.md) | Outbound mail is a per-recipient job that keeps our own Message-ID | Accepted |
| [0016](0016-import-bounds.md) | Imports are bounded by what arrives, not by what a server or client declares | Partly superseded by ADR 0051 |
| [0019](0019-bayes-trains-from-user-labels-in-a-job.md) | The Bayes model trains from User labels, in an Account job | Accepted |
| [0021](0021-sieve-extensions-and-refusals.md) | Sieve adds subaddress, index, mailboxid, special-use and a mime subset, reads part headers from R2 before delivery, and refuses regex, editheader and include | Accepted |
| [0022](0022-held-submissions-reserve-at-release.md) | Held Submissions reserve at release, and hold, cap and release live in the store | Accepted, amended by ADR 0037 and ADR 0068 |
| [0023](0023-mdns-are-a-client-request-the-store-limits.md) | MDNs go out only at a client's request, and the store limits them | Accepted |
| [0024](0024-per-user-seen-overlay.md) | `$seen` is per User, as an overlay on the shared Keyword | Accepted, amended by ADR 0033 |
| [0026](0026-sieve-duplicate-enotify-and-vacation-seconds.md) | Sieve adds duplicate, enotify with mailto and vacation-seconds, each with limits a run cannot pass | Accepted |
| [0030](0030-email-push-is-read-by-the-hub-after-delivery.md) | Email push is read by the Push hub after delivery, not built in the delivery | Accepted |

## IMAP and SMTP

| ADR | Decision | Status |
| --- | --- | --- |
| [0012](0012-imap-readiness.md) | The store keeps the state a native IMAP layer needs, and IMAP waits for inbound TCP | Partly superseded by ADR 0024, ADR 0033, ADR 0034 and ADR 0035 |
| [0020](0020-imap-object-ids-threadid-and-tombstone-retention.md) | IMAP object ids are Account-qualified, THREADID is an Email's first Thread, and Tombstones keep their own retention | Accepted |
| [0034](0034-imap-runs-in-the-worker-holding-the-socket.md) | IMAP runs in the Worker holding the socket, one Account call per command | Partly superseded by ADR 0058 |
| [0035](0035-imap-mailbox-state.md) | IMAP mailbox state: stored HIGHESTMODSEQ, `\Deleted`, EXPUNGE, APPEND and UIDVALIDITY across a Restore | Accepted |
| [0036](0036-smtp-submission-runs-in-the-worker-holding-the-socket.md) | SMTP submission runs in the Worker holding the socket; the From Identity is the envelope sender | Partly superseded by ADR 0058 |
| [0037](0037-smtp-outcomes-are-dsns-filed-in-the-sending-account.md) | An SMTP 250 means committed; later outcomes are DSNs filed in the sending Account; SMTP Submissions are kept 7 days | Accepted |
| [0038](0038-imap-names-namespaces-labels-flattened-shares-and-slashes.md) | IMAP names: namespaces, labels, flattened shares and `/` in names | Accepted, amended by ADR 0069 and ADR 0071 |
| [0040](0040-imap-copy-and-move-across-accounts.md) | IMAP COPY and MOVE across Accounts: a new Email that keeps the source's EMAILID and THREADID | Accepted |
| [0045](0045-mail-client-discovery-follows-the-switches.md) | Mail clients find IMAP and SMTP only once the Operator names a public mail host | Accepted, amended by ADR 0062 |
| [0068](0068-a-send-as-a-shared-accounts-identity-files-a-sent-copy-there.md) | A send over SMTP as a Shared Account's Identity files a Sent copy there, at acceptance | Accepted |
| [0071](0071-an-imap-login-may-act-as-a-shared-account.md) | An IMAP login may act as a Shared Account it holds a Grant on, named by its label as the AUTHENTICATE PLAIN authzid | Accepted, amended by ADR 0072 |
| [0072](0072-an-app-password-scoped-to-one-shared-account-logs-in-as-it.md) | An app password scoped to one Shared Account logs in to IMAP as it, for clients that send no authzid | Accepted |

## Calendars and contacts

| ADR | Decision | Status |
| --- | --- | --- |
| [0025](0025-contacts-live-in-the-account-store.md) | Contacts live in the Account store; sharing is by Account, and the store owns JSContact | Accepted, amended by ADR 0031 |
| [0027](0027-calendars-store-jscalendar-and-expand-on-read.md) | Calendars keep JSCalendar 2.0 in the Account store and expand recurrences on read | Partly superseded by ADR 0061, amended by ADR 0031 |
| [0028](0028-cards-and-events-are-refused-at-the-soft-limit.md) | Contact cards and calendar events are refused at the storage soft limit | Accepted |
| [0032](0032-received-scheduling-messages-apply-behind-an-authentication-gate.md) | Received scheduling messages apply behind an authentication gate | Accepted |
| [0061](0061-caldav-and-carddav-convert-the-stored-json-on-every-read.md) | CalDAV and CardDAV serve the stored JSCalendar and JSContact, converted on every read | Accepted, amended by ADR 0062 and ADR 0063 |
| [0063](0063-caldav-writes-schedule-on-the-server.md) | CalDAV writes schedule on the server | Accepted |

## Sharing

| ADR | Decision | Status |
| --- | --- | --- |
| [0031](0031-objects-are-shared-per-collection-on-top-of-account-grants.md) | Objects are shared per collection on top of Account Grants | Accepted, amended by ADR 0069 |
| [0069](0069-grants-are-a-jmap-type-of-their-own.md) | Grants are a JMAP type of their own, read by every member and changed by an admin; GETACL lists their holders | Accepted |
| [0033](0033-mailbox-shares-see-an-email-through-its-memberships.md) | Mailbox shares see an Email through its Memberships | Partly superseded by ADR 0057 |
| [0057](0057-mailbox-shares-write-through-their-letters.md) | Mailbox shares write through their letters | Accepted |

## Operations and deploy

| ADR | Decision | Status |
| --- | --- | --- |
| [0017](0017-subdomain-domains-route-by-address-rules.md) | A Domain below its zone's apex is routed by one Email Routing rule per Address, and Cubby never touches records it did not create | Accepted |
| [0018](0018-libraries-and-licences.md) | Dependencies are MIT or Apache-2.0, and what no such library does is written in-house | Accepted |
| [0058](0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md) | Public IMAP and SMTP reach the Worker through a TLS relay on a VPS | Accepted, amended by ADR 0064 |
| [0060](0060-the-relay-deploys-to-any-ssh-host-with-one-command.md) | The relay deploys to any SSH host with one command | Accepted |
| [0062](0062-https-services-get-no-srv-records.md) | Cubby's HTTPS services get no SRV records | Accepted |
| [0064](0064-public-imap-and-smtp-may-reach-the-worker-through-spectrum-enterprise.md) | Public IMAP and SMTP may reach the Worker through Spectrum Enterprise, beside the default relay | Accepted |

## Bounded work

| ADR | Decision | Status |
| --- | --- | --- |
| [0042](0042-calls-into-an-account-have-deadlines.md) | Calls into an Account have deadlines; a write past its deadline is reported as unknown | Accepted |
| [0043](0043-full-text-searches-share-a-budget-per-request.md) | A request's full-text searches share a budget of index pages | Accepted, amended by ADR 0048 |
| [0044](0044-bounded-work-per-account-request.md) | A request to an Account does bounded work: a Mailbox destroy finishes in a job, and Thread merges are capped | Accepted, amended by ADR 0046 |
| [0046](0046-destroys-share-a-budget-per-request.md) | A request destroys at most 500 Emails, and their full-text rows are deleted later by a job | Accepted |
| [0047](0047-a-request-parses-within-an-allowance.md) | A request into the Account parses messages within an allowance | Accepted |
| [0048](0048-scans-share-the-search-budget.md) | A request's scans share its full-text search budget, charged at the dearest content a sender can write | Accepted |
| [0049](0049-each-method-call-is-its-own-account-request.md) | Each JMAP method call is a request of its own into the Account | Accepted |
| [0050](0050-an-alarm-does-counted-work.md) | An Account's alarm does a counted amount of work | Accepted, amended by ADR 0051 |
| [0051](0051-the-pull-import-runs-in-a-queue-consumer.md) | The IMAP pull import runs in a queue consumer, its Account asked step by step | Accepted |
| [0052](0052-a-migration-fits-a-wake.md) | A migration fits one wake, and a rewrite of rows is a job | Accepted |
| [0053](0053-the-directory-backup-slices-by-rows.md) | The Directory's backup slice reads a counted number of rows | Accepted, amended by ADR 0054 |
| [0054](0054-a-directory-replay-and-switch-run-in-steps.md) | A Directory replay and switch run a counted step a request | Accepted |

## Agents

| ADR | Decision | Status |
| --- | --- | --- |
| [0055](0055-agents-reach-cubby-through-a-local-mcp-server-over-jmap.md) | Agents reach Cubby through a local MCP server over JMAP, as an app password | Partly superseded by ADR 0059, amended by ADR 0056 and ADR 0065 |
