# Sieve adds subaddress, index, mailboxid, special-use and a mime subset, reads part headers from R2 before delivery, and refuses regex, editheader and include

Status: Accepted (decided 2026-10-21)

Bulwark offers an attachment condition whatever the server advertises and writes it as `require "mime"` with
`header :mime :anychild ...`. Cubby refused that as `invalidSieve`, so a Bulwark user who added one could not save
their filters. Bulwark also switches folder moves to `fileinto :mailboxid` once "mailboxid" is advertised, so the rule
survives a rename. Decided 2026-10-21; RFC text checked on rfc-editor.org, Bulwark's
generator (`lib/sieve/generator.ts`) read at 1.15.0 and on `main` after 1.16.0.

## The set

Added to `SUPPORTED_EXTENSIONS`, and so to the Session's `sieveExtensions`:

- subaddress (RFC 5233). `:user` and `:detail` split at the first "+", the rule the Directory uses for tagged
  addresses; an address without one has no detail and matches no key.
- index (RFC 5260 §6). `:index` counts the named fields, all of the first name before the next.
- mailboxid (RFC 9042). An id is a bare JMAP Mailbox id or a MAILBOXID of the Account at any Epoch
  ([ADR 0020](0020-imap-object-ids-threadid-and-tombstone-retention.md)). `:create` with a missing id creates the
  named Mailbox under a new id.
- special-use (RFC 8579). Attributes map to the fixed roles through model's table; `\All`, `\Flagged` and unknown
  attributes name no Mailbox, and `:create` cannot give the new Mailbox a role.
- mime (RFC 5703 §4 only): `:mime` and `:anychild` on header, address and exists, and `:type`, `:subtype`,
  `:contenttype` and `:param` on header. `:anychild` examines the message's own header as one of the entities, as
  Pigeonhole and Stalwart do (the RFC is silent). `:index` with `:mime` is a compile error: RFC 5703 gives it no
  meaning. foreverypart, break, replace, enclose and extracttext are not part of it.

## Where part headers come from

`:anychild` needs every entity's header, and delivery runs its script inside a synchronous transaction that cannot
await. When the active script has a test with `:anychild` (`examinesParts`), the Account object reads them before the
transaction, beside the spam inputs. It reads the ranges `partHeaderRanges` names, streamed through the MIME scanner,
which keeps multiparts' headers too.

The read is bounded:

- Delivery's read takes at most 32 ranges, skipping the 31 largest leaf bodies of 64 KiB or more, and at most 2 MiB.
  A message whose ranges pass that is not read at all.
- A 2 s deadline aborts the read, which cancels the R2 body being streamed.
- Past the budget or the deadline, or on a failed read, the run examines the message header only and warns, and the
  reason is logged.

Email/get keeps its own four ranges, 256 KiB threshold and `MAX_STREAMED`. Accounts whose script has no `:anychild`
test read nothing more.

Rejected:

- Carrying the part headers in the delivery record: no R2 read, but every delivery of every Account carries them over
  RPC for the few scripts that look.
- Synthesising them from the stored body structure: no I/O and enough for Bulwark's two rules. But `:is` on whole
  values and any parameter beyond name, charset and disposition would be wrong.

The active script is read before those reads, without writing, and the delivery runs it as read: a script activated
meanwhile applies from the next delivery. A stored form this build cannot read is still recompiled and cached inside
the delivery's operation, where writes wait out a move and a recovery. `sieve` imports `mime` for structured field
parsing (RFC 2231 and RFC 2047 parameters); both are pure, and `mime` imports only `model` and `result`.

## Stored scripts

New compiled fields are optional and absent when unused, so `COMPILED_VERSION` stays 1 and a form stored before
loads unchanged. `deserialize` refuses a form that requires an extension the running build lacks: after a rollback, a
later build's form would otherwise run with its new fields ignored. Delivery recompiles from the source instead, that
fails on the extension, and the implicit keep applies.

The protection starts with the commit that adds that refusal. That commit is "sieve: deserialize refuses a compiled
form that requires an extension this build lacks", b2fa4ee3 on the branch that brought these extensions. A build
before it accepts a later form and ignores what it does not know. So that commit is deployed alone first, and no
rollback goes behind it once a script uses one of these extensions.

The refusal is keyed on extensions, so it cannot see a new field under an extension a build already supports. Such a
field needs a `COMPILED_VERSION` bump, which every earlier build refuses.

## Refused

- regex (draft-ietf-sieve-regex-01, expired 2010). The draft requires limiting runaway expressions. V8's `RegExp`
  backtracks and cannot be interrupted, so one pattern could block the whole Account object; RE2 compiled to WASM is
  BSD-3-Clause, outside [ADR 0018](0018-libraries-and-licences.md). Revisit only with an in-house linear-time engine
  whose work is charged to the step meter.
- editheader (RFC 5293). Stored messages are immutable, content-addressed R2 objects
  ([ADR 0003](0003-per-account-blob-prefix-and-refcount.md), [ADR 0005](0005-inbound-commit-point-is-r2.md)). An edit
  needs a second R2 write the synchronous transaction cannot make, breaks DKIM on redirect, and lets a script forge
  trust headers. imap4flags already covers tagging.
- include (RFC 6609). One script is active, and Bulwark includes only a server-managed "vacation" script, which
  Cubby's native VacationResponse replaces.
- extracttext, replace and enclose need decoded part bodies or rewrite the message, as editheader does.
- ihave needs deferred validation for scripts that run on no other engine.
- environment is cheap but no client uses it.
- fcc would add a filing step to the send job.
- imapsieve has no IMAP to run in ([ADR 0012](0012-imap-readiness.md)).
- redirect-dsn and redirect-deliverby need SMTP parameters `send_email` does not take.

duplicate, enotify with mailto, and vacation-seconds were added later, each with its own limits
([ADR 0026](0026-sieve-duplicate-enotify-and-vacation-seconds.md)).

## Consequences

- A `message/rfc822` part is examined by its own header, not the header of the message inside it: the scanner keeps
  such parts whole.
- `:anychild` examines at most `LIMITS.maxMimeEntities` (256) entities, the message's own first, and one test stops
  before the entity that would take it past `LIMITS.maxMimeFieldsPerTest` (1,024) header fields. The rest of the
  message is opaque to it, as is anything past the scanner's `MAX_DEPTH`, `MAX_PARTS` and header budgets, and the run
  warns once. An attachment named only in a later part is then missed.
- Each entity examined costs a step, so one `:anychild` test spends at most 256 steps on entities plus its
  comparisons. A message of thousands of empty parts no longer exhausts the 10,000-step budget, whose abort would drop
  every action, a `reject` included. A script with dozens of `:anychild` tests can still reach it on such a message,
  and the run then keeps the message.
