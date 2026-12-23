# Imports are bounded by what arrives, not by what a server or client declares

Status: Partly superseded by ADR 0051 (decided 2026-10-14)

Cubby imports mail two ways:

- a server-side IMAP pull, run in slices from the Account's alarm
- JMAP `Email/import` from any client, the CLI's `push-mbox` and `push-maildir` included

Both take bytes from a party Cubby does not trust, inside an Account object that has three limits:

- 128 MB of isolate memory
- a 15-minute alarm wall time
- a cap on subrequests per invocation: 10,000 by default, and Cubby sets `limits.subrequests` to 1,000,000 Worker-wide since the IMAP session (ADR 0034)

Each bound is therefore set from the bytes actually received, and every refusal is terminal so nothing is retried forever. Superseded for where the pull runs by [ADR 0051](0051-the-pull-import-runs-in-a-queue-consumer.md) (2026-10-29): it runs in a queue consumer and asks the Account step by step.

## Decision: the IMAP pull

- The client is `imapflow`, pinned exactly (`package.json`), because the job reads its error fields and hooks its parser stream. It is loaded on the first login so isolates that never import pay nothing at start. It is the one maintained JS IMAP client with official Workers support (MIT, as are its dependencies); the alternative was an in-house client over `emailjs-imap-handler`.
- The server is hostile. imapflow turns every atom of a response into an object of some 180 to 220 bytes (2.9.1, measured 2026-10-23; 200 to 330 before 2.5.9). Its defaults allow a 1 GiB literal and a 2 GiB response. So:
  - The session's line, literal, response and per-command bounds are set far lower (`packages/worker/src/account/import/source.ts`).
  - COMPRESS is off (the hostile server pays wire bytes for what it sends).
  - A group stops taking bodies once its received bytes, not its declared sizes, reach the group budget.
- The caps contain the measured attacks: long lines, a response split into tens of thousands of literals, and multi-response SEARCH. But the parser remains a large third-party parser at a network boundary: an unmeasured input could still exhaust one isolate before a JavaScript timer runs. Each slice writes a running marker before connecting. Three consecutive slices killed by the platform fail the Import and delete its credential, separately from ordinary failures, which back off for 48 hours.
- BODY FETCH never uses an open-ended range: imapflow would drain the rest of the folder and the slice would hang to the alarm limit. Messages are fetched as explicit UID sets of 50; one over 8 MiB streams in 5 MiB partial FETCHes into an R2 multipart upload.
- A message that misses its scaled deadline (20 s plus its size at 1 MB/s) is skipped as `tooSlow`, never retried within the slice. So a trickling server costs at most one message a slice.
- The credential is sealed in the Account's own storage, not in Worker env. A secret set after a deploy is invisible to a live Durable Object until the next deploy or eviction. Backups write it as null; point-in-time recovery can bring it back, and the next settings push and its 7-day expiry delete it again.
- Hosts are checked as literals and suffixes only, never resolved; `connect()` refuses private and Cloudflare addresses at connect time.

## Decision: `Email/import`

- Each call takes at most 50 Emails (`maxImport` in `packages/jmap/src/core/types.ts`) while the Session advertises `maxObjectsInSet` 500. Raising it waits on a staging measurement of production R2 latency, the one number a local run cannot give (decided 2026-10-14). Thresholds for 500: CPU under 10 s, no subrequest or R2 errors, concurrent requests answered during preparation.
- Preparation runs outside the Account's queue, holding one import lease per Account. Without it, four concurrent requests of two 50-message imports each, all within every per-request limit, held 148 MiB of live heap against a 128 MB isolate (measured 2026-10-15). A request waiting 30 s for the lease runs unprepared in the queue instead.
- Parsed records are counted against a 16 MiB budget at their in-memory size (strings at two bytes a character plus overhead). Measured on V8 this count is 1.18 to 2.9 times the real heap growth, so it is an upper bound.

## Consequences

- An Import from Gmail Workspace needs XOAUTH2, not built: Import/set create answers `unsupportedProvider`.
- On the Free plan, 100,000 SQLite rows written per day allow about 2,000 imported messages a day at any batch size.

## Platform facts

- `imapflow` on Workers (2.0.0 and later, with `nodejs_compat`) works over implicit TLS only: the runtime cannot upgrade a connected socket, so STARTTLS fails. `rejectUnauthorized: false` is refused with `ERR_OPTION_NOT_IMPLEMENTED` (both from the imapflow README, read 2026-10-13). Port 143 is not offered.
- `connect()` sources from a Cloudflare prefix that is not published, so providers cannot allowlist it; no provider documents blocking it, and login-risk alerts are unverified. Port 25 is prohibited.
- An open TCP socket keeps a Durable Object alive for at most 15 minutes; an alarm handler has a 15-minute wall time (Cloudflare docs, read 2026-10-13).
- Gmail: port 993 only, an app password needs 2-Step Verification, at most 15 simultaneous IMAP clients, and Workspace caps IMAP download at 2,500 MB a day. Fastmail and Purelymail: port 993 with app passwords.
- Measured on Purelymail (2026-10-13, imapflow 2.4, sequential R2 writes): about 57 messages a minute at about 1.1 MB/s, bound by R2 writes. One batch of 50 carried 235 MB without exhausting memory. Gmail and Fastmail are unmeasured.
- R2 throughput from an Account object (2026-10-19, medians, MB/s): streamed put 8.2 to 15.7 and first get 10.7 to 13.3 across regions. A put in the bucket's region ran at 22 to 37. A multipart part costs about 1.2 s of latency whatever its size, so the pull keeps two in flight. The worst single runs were 2.9 and 4.4 MB/s, which the 1 MB/s deadline floor leaves 3 to 4 times headroom for.
- imapflow adds about 1.7 MiB (460 KiB gzipped) to the Worker bundle and 15 to 20 ms of startup CPU when loaded at isolate start.
