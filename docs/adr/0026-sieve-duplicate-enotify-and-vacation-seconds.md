# Sieve adds duplicate, enotify with mailto and vacation-seconds, each with limits a run cannot pass

Status: Accepted (decided 2026-10-22)

[ADR 0021](0021-sieve-extensions-and-refusals.md) left these three as a later tier:

- duplicate drops the second copy of a cross-posted or list-plus-Cc message, which E1 cannot merge because the copies'
  bytes differ.
- enotify sends a short alert to a second address without forwarding the body.
- vacation-seconds allows reply intervals shorter than a day.

Decided 2026-10-22, with the owner taking each recommended option; RFC text checked on
rfc-editor.org (RFC 7352, RFC 5435, RFC 5436, RFC 6131). The limits are in `LIMITS` (`packages/sieve/src/limits.ts`)
and `packages/store/src/mail/sieve-policy.ts`.

## duplicate (RFC 7352)

- The interpreter's `duplicateSeen` only reads. The ids to record come back in `ExecutionResult.duplicates`, empty when
  the run aborts. Delivery writes them in the transaction that commits the delivery, on the stored, discard and
  reject paths alike. RFC 7352 updates the list only when the script "finishes successfully".
- A run looks up a bounded number of duplicate tests, one indexed point read each; later ones are false with a
  warning. A script cannot turn one delivery into an unbounded number of reads and writes, and the cost is a missed
  duplicate in a script with many tests.
- `:seconds` has a default and a maximum, clamped silently as RFC 7352 asks, so the vacation prune bounds how long a
  flood of unique ids stays.
- The store keeps a hash of the handle and id, never the id itself, as RFC 7352 asks. The handle has no column of its
  own, since nothing lists or clears ids by handle.
- A forged Message-ID can suppress a later genuine message under it. RFC 7352 accepts this and asks users to be
  conservative; the Account object runs deliveries one at a time, so two copies cannot both pass as new.

## enotify with mailto (RFC 5435, RFC 5436)

- mailto is the one method. The method must be a constant string: a variable is a compile error. That is stricter
  than RFC 5435's "SHOULD NOT" for variables holding message data, and closes a route to make the Account mail any
  address the sender names. As the method is constant, a mailto URI Cubby would not send to fails when the script is
  saved. Another scheme stays a run-time error, as RFC 5435 §3.2 asks, which `valid_notify_method` lets a script avoid.
  `:encodeurl` stays advertised though no notify method can use what it builds.
- A run queues one notification to a few recipients, and an Account a bounded number an hour, counted in the store
  (`claimNotification`). So the cap holds whichever protocol later queues one. RFC 5435 recommends one per run when no
  use needs more.
- The notification is a system send. So it reserves at run like a vacation reply, and meets the Account's budgets, the
  Directory ceilings, outbound risk scoring, the suppression list and a suspension. It goes from an Address the
  Account owns, whatever `:from` asks.
- Loop guards: none for mail in the spam band or with an `Auto-Submitted` field other than "no" (RFC 5436 SHOULD
  NOT). The notification carries `Auto-Submitted: auto-notified; owner-email="<primary>"` first. So two Accounts
  notifying each other stop at the first hop.
- A notification goes out on the reject and discard paths too: RFC 5435 makes notify independent of the keep.
- No notify argument reaches a header field but the subject, which is one line without control characters, cut by
  code point. Every notification is logged with its recipients hashed (RFC 5435 MUST log).
- A trigger with a null reverse path gets no notification, as it gets no vacation reply. RFC 5436 §2.7 says the
  notification's envelope sender "MUST be empty as well", and `send_email` documents no null reverse path. The same
  section says such messages MUST be allowed to trigger notifications. Skipping breaks that rule rather than sending
  from an Address, which could let a bounce or a daemon's message start a loop.

## vacation-seconds (RFC 6131)

`:seconds` replaces `:days`, and the capability implies vacation. RFC 6131 lets a site set a minimum. Cubby's is an
hour, so `:seconds 0` replies at most hourly rather than to every message, and the maximum is the `:days` one. The
hourly cap on vacation replies still applies.

## Stored scripts

Each extension adds optional compiled fields under its own capability, so `COMPILED_VERSION` stays 1. A build before
them refuses a form that requires them (ADR 0021). It recompiles from the source, which fails, so the implicit keep
applies.

## Rejected

- Recording at test time: an aborted run would have consumed the id, and RFC 7352 forbids it.
- Storing ids in clear: a table of Message-IDs and script values outlives the mail it came from.
- Notify methods with variables, and methods other than mailto: no client generates them, and each widens who the
  Account mails.
- Truncating a mailto URI's recipients to the limit: the script would send to fewer people than it names, silently.
- A notification per matching rule: RFC 5435 recommends a limit of 1 when no use needs more.
