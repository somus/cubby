# @cubby/sieve

Cubby's own Sieve parser, validator and interpreter (in-house for the reasons in
[ADR 0018](../../docs/adr/0018-libraries-and-licences.md)), and the extension set and refusals of
[ADR 0021](../../docs/adr/0021-sieve-extensions-and-refusals.md). It is a pure library: no I/O, no clock reads, no Node or
Workers APIs of its own. For structured MIME fields it uses `@cubby/mime`, which is as pure but relies on
platform globals such as `TextDecoder`, so the package type-checks against the Workers types. `SUPPORTED_EXTENSIONS` and `LIMITS` in `src/limits.ts` are what `sieveExtensions` advertises and what a
run may spend; any other extension in `require` fails with `invalidSieve` at the position of its name.

## What the host provides

`execute(script, input, env)` asks the host for everything outside the message (`ExecutionInput` and `ExecutionEnv`
in `src/interpreter.ts`):

- `env.now` is the one instant every `currentdate` test in a run sees; `env.timeZoneOffsetMinutes` is the "local"
  zone for date tests without `:zone` (UTC when absent).
- `env.mailboxExists` answers `mailboxexists` and fills `exists` on a `fileinto` without `:create`.
- `env.mailboxIdExists` answers `mailboxidexists` and decides whether a `fileinto :mailboxid` keeps its id. Which id
  forms name a Mailbox is the host's: delivery reads a bare JMAP id or a MAILBOXID of the Account (ADR 0020).
- `env.specialUseExists(attribute, mailbox)` answers `specialuse_exists` and decides whether a `fileinto :specialuse`
  keeps its attribute; delivery maps the attribute to a role with `roleOfSpecialUse` from `@cubby/model`.
- `env.vacationSeen` is the vacation dedup. When it returns true the action is dropped with a warning.
- `env.duplicateSeen({ handle, id })` answers a duplicate test from earlier runs; it only reads. The host records
  `result.duplicates` (each id for its `seconds`) with the delivery, and only for a run that was not aborted, as
  RFC 7352 requires; delivery stores a hash of the handle and id, never the id.
- `input.envelopeTo` is the original recipient including any `+tag`, so `envelope :localpart "to"` can place by
  subaddress. `input.envelopeFrom` is `""` for the null reverse-path and `null` for no envelope.
- `input.spamScore` is the clamped 0 to 10 score from `@cubby/spam`, `null` when the message was not scored.
- `input.partHeaders` is every MIME entity's header fields, the message's own first, in the order they appear (the
  scanner's `containers` option). Delivery reads them from R2 only for a script with an `:anychild` test
  (`examinesParts`); absent or null, `:anychild` examines the message header only and the run warns once.

The host keeps these duties:

- The vacation skip list. The `vacation` action carries the script's expanded
  `:addresses` so the host counts them as the Account's own in the To/Cc check and the "sender or From is ours" check.
  Its `sender` is the envelope sender, bare and lowercased, as the dedup key; the reply goes to that envelope sender
  with its local part's case kept (RFC 5230 §4). A run without an envelope sender produces no `vacation` action.
  `subject: null` means the host builds `Auto: <subject>`.
- The implicit keep. `implicitKeep` and `keywords` (the final imap4flags variable as JMAP keywords) are returned; the
  host applies the spam-aware placement.
- `reject` and `ereject`: the host refuses the message at SMTP time (`setReject`) and sends no MDN.
- `notify`: the action carries the mailto URI's recipients (plain addresses, already checked), the URI's subject and
  body, `:message` and a `:from` that is an address. The host decides whether to send (spam band, Auto-Submitted, its
  hourly cap), chooses an own From whatever `:from` asks, and must keep every value out of the header but the subject,
  on one line.

## Client rules marker

The server has no rules model. Cubby's client compiles its simple rules to Sieve and round-trips them through the
script's first line, `# cubby-rules:v1 <base64url JSON>`; it shows a script without that line as raw Sieve. To the
server and this library the line is an ordinary comment: nothing reads or writes it, and `SieveScript/set` stores the
uploaded bytes unchanged, so the marker survives.

## Execution semantics

- `keep`, `fileinto` and `redirect` without `:copy`, `discard`, `reject` and `ereject` cancel the implicit keep.
- `keep` and `fileinto` take the internal flags at the moment they run, or their `:flags`. `\Seen`, `\Answered`,
  `\Flagged` and `\Draft` become `$seen`, `$answered`, `$flagged` and `$draft`; other flags are lowercased;
  `\Deleted`, other system flags and invalid keywords are dropped with a warning.
- Duplicate `keep`, same-Mailbox `fileinto` (keywords merged) and same-address `redirect` are suppressed before the
  action count is checked.
- `reject` and `ereject` cannot be combined with `keep`, `fileinto`, `redirect`, `vacation` or another reject;
  `discard` is allowed. A `vacation` that ran counts even when `vacationSeen` or a missing sender dropped its action.
- A `fileinto` whose mailbox expands to the empty string is a runtime error.
- `fileinto :mailboxid` and `:specialuse` carry the id or attribute on the action only when a Mailbox has it, and the
  host files there; otherwise the action files by name, as if the tag were absent. With `:create` the named Mailbox
  is created under a new id and without a role, since Cubby's roles are fixed (conformance item M3).
  `\All`, `\Flagged` and attributes Cubby does not know name no Mailbox. An invalid attribute is a compile error,
  or, from a variable, a warning and filing by name.
- `vacation` may run once. `:days` and `:seconds` (vacation-seconds, which implies vacation) are clamped to `LIMITS`;
  the `:seconds` minimum means `:seconds 0` does not reply to every message. The action and `VacationLookup` carry
  the window in seconds. Without `:handle`, the handle is a hash of the reason,
  subject, from and mime arguments.
- `spamtest`: `"0"` when the message was not scored, otherwise `max(1, floor(score))`, so the spam band (6 and above)
  is exactly `spamtest :value "ge" :comparator "i;ascii-numeric" "6"`. With `:percent` (needs `spamtestplus`, as
  RFC 5235 requires) the value is `round(score * 10)`. `:count "eq"` against `"1"` is true when scored. Without
  `:comparator "i;ascii-numeric"`, `:value` and `:count` compare as strings, so `"10"` sorts before `"6"`.
- `:user` and `:detail` (subaddress) split the local part at its first "+", as the Directory does: `a+b+c` has user
  `a` and detail `b+c`, `a+` has detail `""`, and an address without a "+" has no detail, so it matches no key and
  `:count` leaves it out. The null reverse path has user `""` and no detail.
- `:index n` (with `:last`, from the bottom) on header, address and date tests counts the named fields, every field of
  the first name before those of the next; address counts fields, not the addresses in them. An index past the last
  field gives no value: the test is false and `:count` is 0.
- `:mime` without `:anychild` reads the message header; with it, the entities in `input.partHeaders`, the message
  itself included, each costing a step, and the test holds when it holds for one of them. Only the first
  `LIMITS.maxMimeEntities` (256) entities are examined, and one test stops before the entity that would take it past
  `LIMITS.maxMimeFieldsPerTest` (1,024) header fields; the rest are opaque, and the run warns once. So a message of
  thousands of empty parts cannot spend the step budget and abort the run, which would drop a `reject`. `:anychild`, `:type`,
  `:subtype`, `:contenttype` and `:param` without `:mime` are compile errors, and so is `:index` with it.
- `:type`, `:subtype` and `:contenttype` read a Content-Type's type, subtype or both (lowercased), and a
  Content-Disposition's disposition (`:subtype` gives `""`). Any other field gives `""`, which `:count` does not count;
  a Content-Type without a subtype gives nothing. `:param` gives the named parameters, RFC 2231 continuations and
  charsets and RFC 2047 words decoded (`parseStructured` from `@cubby/mime`). `address :mime` reads any named field
  as an address list.
- `duplicate` tracks the first Message-ID, the first `:header` field (unfolded, trimmed) or the `:uniqueid` string,
  case-sensitively, under its `:handle` (`""` without one). A missing field, an invalid field name and `:seconds 0`
  are false and record nothing. `:seconds` has a default and is clamped to a maximum without a warning (`LIMITS`). An
  id first seen in this run, or seen with `:last`, is in `result.duplicates`, once per handle and id with the longest
  `:seconds`; one seen before without `:last` keeps its expiry. Only `LIMITS.maxDuplicateTests` tests a run call
  `duplicateSeen`; later ones are false, with a warning.
- `notify` (enotify) takes a constant method; one with a variable is a compile error, and so is a mailto URI
  `parseMailto` refuses (too many or no recipients after deduplication without case, an address that is not plain
  printable ASCII, a bad escape), so the script does not save. Another scheme is a runtime error, which a script can
  avoid with `valid_notify_method`. Only to, cc, subject and body are read from the URI. A run queues at most
  `LIMITS.maxNotifications`; a later notify is dropped with a warning. notify does not cancel the implicit keep, and
  `:importance` other than 1, 2 or 3 from a variable is 2, with a warning. `valid_notify_method` holds when every URI
  passes the same checks, a step and one per 4 KiB of URI each; `notify_method_capability` gives `maybe` for `online`
  on such a URI and no value otherwise. `:encodeurl` percent-encodes every UTF-8 octet outside RFC 3986's unreserved
  set, at precedence 15.
- `body :text` matches `record.ftsText`. `:raw` matches the undecoded body after the header block of `raw`, at most
  `LIMITS.maxBodyScanBytes`; without `raw` it matches `ftsText`. `:content` matches `ftsText` when any listed type is
  in the text family, and nothing otherwise.
- Runtime errors and exceeded bounds abort the run: `aborted: true` with the error, no actions, no keywords and the
  implicit keep.
- Steps: every test and every key comparison costs 1; scanning a value costs 1 per 4 KiB, charged once per value
  however many keys it is tried with; every extension of a `*` in `:matches` costs 1 plus 1 per 4 KiB it skips.

## Known gaps

- `?` in `:matches` matches one Unicode code point, not one octet as `i;octet` strictly defines it.
- `i;octet` ordering for `:value` uses UTF-16 code unit order, which differs from octet order only beyond U+FFFF.
- `body :content` does not walk MIME parts: the record has no per-part decoded text.
- `:anychild` examines a `message/rfc822` part's own header, not the header of the message inside it, and nothing
  past the scanner's `MAX_DEPTH`, `MAX_PARTS` or header budgets.
- RFC 2047 words in charsets other than UTF-8, US-ASCII, ISO-8859-1 and windows-1252 are decoded as UTF-8.
- `deserialize` checks structure, not meaning: it does not re-check `require` against the extensions used. A version
  bump, or a required extension this build does not support (a form written by a later build, read after a
  rollback), means recompiling from the script blob.
