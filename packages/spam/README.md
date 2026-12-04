# @cubby/spam

Spam scoring for inbound mail. `score(record, ctx)` is pure and synchronous over the `DeliveryRecord` and injected
Account state. Network lookups (Spamhaus DQS) and storage (Bayes tokens, contacts) belong to the caller, the Account
DO. Weights and thresholds are `DEFAULT_WEIGHTS` and `DEFAULT_THRESHOLDS` in `src/weights.ts`. `ScoreResult.score` is
the Sieve `spamtest` input; `@cubby/sieve` defines the value a script sees.

## Policy

- No mail is rejected at SMTP time because of its score, and a DQS hit only adds points. The verdict files to Junk
  through the implicit keep and sets `$junk`; Sieve's explicit actions win.
- Delivery verdicts never train the model. Only User actions train (below).
- There are no allow or block lists: Sieve covers blocking and `contacts` covers trust.
- DQS is off by default. Each Operator supplies their own key as the `DQS_KEY` Worker secret, never a setting, and
  Cubby never ships or proxies one ([ADR 0018](../../docs/adr/0018-libraries-and-licences.md)).
- The DQS IP zones are not queried, because Cloudflare already rejects those hits; `dqsTargets` skips IP links.
- `X-CF-SpamH-Score` has weight 0 (`cfSpamPerPoint`) until its behaviour is observed on real traffic.

## What the caller provides (`ScoreContext`)

- `contacts.has(addressOrDomain)` over the Account's contacts, keys lowercase; domains are queried in ASCII form and,
  for IDNs, also in Unicode form. `contacts.domains(fromDomain)` returns the look-alike candidates and must include
  the From domain when it is itself known.
- `dqs`: answers for `dqsTargets(record)`. The caller queries DBL and ZRD over DoH within one 2 second budget per
  message, maps `127.255.255.x` and timeouts to `unknown`, and caches answers for 1 hour. Omit when DQS is off.
- `archiveEntries`: from `readArchiveEntries`, which the caller runs before scoring through its own `RangeReader`.
  `score` itself never reads attachment content.
- `thresholds` are server settings with per-Account overrides; `weights` are the server settings
  `spam.weights.<name>`, with no per-Account override. Both are partial; missing values use the defaults.
- Domain-level contact matching skips `FREE_MAIL_DOMAINS`: one friend at gmail.com must not vouch for every gmail.com
  sender. An exact address match always counts.

## Training and the token store

Training events, which the caller applies with `train` and `untrain`: a User moves an Email into Junk or sets `$junk`
(spam); moves it out of Junk to anywhere but Trash, or sets `$notjunk` (ham). Each Email trains at most once per
direction, recorded in `emails.trainedAs`; a move the other way untrains the old label and then trains the new one.
The Account DO trains in a job after the update commits
([ADR 0019](../../docs/adr/0019-bayes-trains-from-user-labels-in-a-job.md)).

A `TokenStore.increment(tokens, label, delta)` adds `delta` to the label's count of each token and to the label's
document total, clamps at 0, deletes rows that reach 0 and 0 (so an untrain never creates one), and marks the tokens as
updated now. It keeps at most
`BAYES_TOKEN_CAP` rows, evicting the least recently updated first. `createMemoryTokenStore` is the reference
implementation of exactly these rules; `packages/worker/src/account/bayes.ts` is the Account's.

## Look-alike data

`src/generated/confusables.ts` is generated from Unicode `confusables.txt` (UTS #39; version in
`CONFUSABLES_VERSION`) by `bun run build:confusables`, which downloads the latest file or reads a local path given as
an argument. Commit the regenerated file; nothing fetches it at runtime. A new version, or a tldts upgrade, changes
`DOMAIN_SKELETONS_FINGERPRINT`, and each Account rebuilds its stored contact-domain skeletons at wake-up when its
recorded fingerprint differs.

## Licences

- Unicode data: Unicode License v3; the notice is in `THIRD_PARTY_NOTICES.md` and referenced from the generated
  file's header.
- `tldts`: MIT; it embeds the Public Suffix List under MPL-2.0. Both notices are in `THIRD_PARTY_NOTICES.md`.
- No pre-trained model or corpus ships ([ADR 0018](../../docs/adr/0018-libraries-and-licences.md)). Tests build
  their messages in code.
