# @cubby/worker

The one Cubby Worker: the `fetch`, `email`, `queue` and `scheduled` handlers and the `Directory`, `Account` and
`PushHub` Durable Object classes (`src/index.ts`). One deploy is one Worker version, and a rollback restores one whole
version; the rollback gate compares the schema versions each version recorded (`src/schema-versions.ts`).

Checks run as CONTRIBUTING.md describes; `test/workerd/**` runs in workerd through `vitest.workers.config.ts`.

## Wrangler configs

`wrangler.jsonc` and `wrangler.bridge.jsonc` are the local configs (`ENVIRONMENT` `dev`, which opens the dev seed),
read by `wrangler dev`, the workerd tests and the conformance harness, and they are the only place a binding is
declared. Nothing deploys them. `bun run wrangler:config` renders the deployable ones from them
(`packages/cli/src/wrangler-config.ts`), renaming each `cubby-dev` resource to `cubby-<env>`, the names
`cubby setup infra --env <env>` provisions:

- the repository root's `wrangler.jsonc`, committed: environment `production`, Worker `cubby`, no account, route or
  location hint. The Deploy to Cloudflare button deploys it. Rerun `bun run wrangler:config` after changing a binding
  here; a CLI test fails while it is stale.
- an Operator's own environment, `bun run wrangler:config --env <env>`: the private overlay
  `environments/<env>.jsonc` (gitignored) merged on top, giving `environments/<env>.wrangler.jsonc` and
  `environments/<env>.bridge.wrangler.jsonc` for `wrangler -c`. `bun run deploy --env <env>` renders them itself.

An overlay sets what is the Operator's own: `name`, `account_id`, `routes`, `workers_dev`, `vars` such as
`DIRECTORY_LOCATION_HINT`, an extra binding such as `MAIL_REPLICA`, rate limit `namespace_id`s (unique per account),
and under `bridge` the bridge Worker's routes. Objects merge key by key and binding arrays by binding name, so an
overlay changes or adds a binding but cannot drop one; `routes` and other arrays are replaced. The bridge is named
`<name>-imap-bridge`, bound to the Worker, on its account. A real example is in
[docs/install.md](../../docs/install.md).

## Importing a message from an Upload

Email/import and IMAP APPEND take a message the same way (ADR 0005: the R2 write before the Account commit), through
`src/account/import/prepare.ts`. Email/import's Account DO path runs `planImports` and `prepareImports` before the
request joins the queue, and the commit in `@cubby/jmap` takes the result through `AccountBinding.preparedImports`.

IMAP APPEND, once the session has streamed the literal into a recorded Upload, calls:

1. `prepareAppend(binding, blobId, { limits, now })` outside the serialised section, under the Account's import
   lease (`ImportAdmission`) as `prepareImports` is. It streams the Upload into its content-hash key and parses it.
   Its `outcome` is the prepared message or the refusal as a JMAP SetError, which the session maps: `tooLarge` past
   `importLimit` (APPENDLIMIT, `maxSizeUpload` up to 25 MiB), `overQuota` past the soft limit, `rateLimit` for an R2 fault a
   retry can get past, `invalidProperties` for a missing Upload or bytes that do not match its record.
2. `commitAppend({ db, store }, message, { mailboxId, flags, receivedAt, viewer, letters })` in the serialised
   section. It refuses `rateLimit` when the blob delete job removed a revived object since, `overQuota` past the
   soft limit, then calls the store's `appendIn`, whose own refusals (unknown Mailbox, no `i` right, an invalid
   keyword) it returns unchanged. `receivedAt` is INTERNALDATE.
3. `retainUnheld(db, store, written, now)` in the serialised section, after the commit or a refusal, with the
   `written` that `prepareAppend` returned, so an object no Email took becomes eligible for the blob delete job.
   The Account's `imap` op `append` runs all three, then ends the Upload (`expireUpload`).

## SMTP submission's MIME

The SMTP session puts the final MIME under the From Account's prefix (`src/smtp/prepare.ts`) before it calls
`Account.smtp` `submit`, so the object exists before any row references it. The Account discards MIME no new
Submission took, after a refusal, a duplicate, a fault or a submit of another contract version: it becomes an
unreferenced blob for an hour and the blob job deletes it. A submit answering `repairBlob` committed a hash the blob
job deleted within the day, maybe after the session's put: the session puts the same bytes again before it answers.

On its own error path (a submit that failed without an answer, after its one keyed retry) the session calls
`discard {mimeHash, size}`, which is idempotent. When the Account cannot be reached at all, the object stays in R2
with no row: drift, which the weekly blob reconcile reports as an orphan and does not delete.

## SMTP submission's parameters

`submit` takes the ESMTP parameters as `SmtpParameters`: null, or strings (or null) by keyword, the form the
Submission's envelope keeps and the store's DSN rules read. Any other value refuses the submit as `invalid`. The
session converts `@cubby/smtp`'s parsed parameters with `src/smtp/params.ts`: MAIL's RET as written (`FULL` or
`HDRS`) and ENVID xtext-decoded; RCPT's NOTIFY as `NEVER` or its kinds joined by commas (`SUCCESS,DELAY`), and ORCPT
as `<addr-type>;<address>`, the addr-type kept verbatim and the address xtext-decoded. SIZE, BODY and AUTH are not
kept.

## Logs

Every handler and Durable Object writes one-line JSON to Workers Logs, carrying the `requestId` the edge generated.
No log line carries message content, a subject, a header value, a request or response body, a credential or a
secret. A fault log keeps the error's name and at most the first 200 characters of its message. Delivery logs name
the envelope addresses only as HMACs keyed with `INTERNAL_MARKER` (`logDelivery` in `src/inbound/common.ts`).
