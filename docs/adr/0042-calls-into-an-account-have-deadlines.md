# Calls into an Account have deadlines; a write past its deadline is reported as unknown

Status: Accepted (decided 2026-10-27)

Decided 2026-10-27 by the owner. Of the two options for edge deadlines, the owner chose the
simpler one first: deadlines with unknown outcomes for writes, without the accept handshake.

## Context

A Durable Object RPC has no time limit while its caller stays connected. On staging on 2026-10-27 fresh Account
objects ran no method at all for 2 to 4 minutes, and every call into them waited that long.

- Reads that wait on the Account's operation queue had no total deadline. [ADR 0013](0013-durable-object-placement.md)
  said 6 s, which held only for calls that nothing queues.
- Calls with effects had none.
- A JMAP request whose call failed became one HTTP 503 for the whole request, discarding other Accounts' results.
- Copies between Accounts awaited the source inside the target's queue, so a stalled source froze the target.
- The post-deploy sweep pinged one target at a time with no deadline.

The healthy calls set the floor. On staging from 2026-10-20 to 10-27, the longest healthy JMAP requests took 12.3 to
15.6 s: one client's writes and the reads queued behind them. Only 20 of about 132,680 requests went past 15 s, all in
incidents. A healthy `deliver` took 1.1 s at most. A write's own R2 calls are bounded at `R2_CALL_TIMEOUT_MS` (8 s)
plus its bytes at 1 MB/s, about 34 s for a 25 MiB message.

## Decision

- **Reads** that wait on the Account's queue (JMAP, IMAP and SMTP reads, `currentState`, `emailPush`, `mayUpload`,
  `listObjectShares`) are still hedged and retried, and fail after `READ_DEADLINE_MS`, 25 s. That is 1.6 times the
  longest healthy request, and answers before Bulwark's 30 s request timeout. Calls that nothing queues keep 6 s.
- **Writes** made for a client (JMAP, IMAP and SMTP writes, `recordUpload`, `claimShareDownload`) are still sent
  once. The caller gives up after `WRITE_DEADLINE_MS`, 40 s, above the R2 deadlines a write's own work can reach. The
  write may still run and commit, so its outcome is unknown, and each protocol reports that with the idempotency it
  already has:
  - JMAP: `serverFail` with "outcome unknown; resynchronise with /changes before repeating the call" for each write
    of the batch (docs/jmap-conformance.md C4).
  - IMAP: `BYE [UNAVAILABLE]`, as for any write without a definite answer (ADR 0034).
  - SMTP: the submit is sent again once under the same `submitKey`, then `451 4.3.0`.
- **Inbound delivery** waits `DELIVERY_DEADLINE_MS`, 15 s, then takes the existing retry path under the same
  `deliveryId`. The Account checks the receipt again in the commit's transaction, so a late commit and its retry
  store the message once.
- **JMAP answers per method** (RFC 8620 §3.6.2). A batch's call may fail without a refusal: a deadline, a lost
  connection, a fault of the object.
  - Such a batch answers `serverUnavailable` for each read-only call and, in a batch with a write, the unknown
    `serverFail` for each write.
  - The rest of the request runs.
  - The Account's later batches in the same request are not sent, and answer `serverUnavailable` at once.
  - A refusal with a status keeps its answer.
  - Such a fault is logged as `accountCallFailed` (fields `error`, `message`, `rpcAttempts`, `write`), no longer as
    the request's `requestFailed` (`faultName`, `faultMessage`), so saved log queries need the new names.
- **Lost objects.** A call to an Account may give up while its first attempt has still not answered. The calling
  isolate then marks the object lost for 30 s, or until a call to it is answered. Its idempotent calls then get one
  attempt, with no hedge and no retry, which spares a stalled object the duplicates. An object that answered late is
  only slow, as before, and gets no hedge. The Directory is never marked lost: every request needs that one object,
  and its hedges and retries are worth more than the duplicates they spare. A call past its deadline also gives the
  next call a fresh stub, as a failed call does.
- **Copies between Accounts.**
  - `readForCopy` and its card and event twins run outside the source's queue, so they are bounded reads (6 s); one
    past it is `serverUnavailable` for the copy.
  - The destroy of the originals (`destroyForCopy` and its twins) is a write, given up after 40 s; the copy stands
    and its implicit /set answers the originals `notDestroyed` with `serverFail`.
  - A stalled source holds the target's queue for at most these deadlines in turn. A read and then a destroy is
    6 + 40 s, and a request with several copy calls waits for each.
- **The post-deploy sweep** waits `PLACEMENT_DEADLINE_MS` (10 s) for each ping. A target past it fails into the
  existing retry set, and the pass goes on.
- Calls with effects that the Directory, a Push hub or a job makes stay `once`, without a deadline. Each loop retries
  its own, and their idempotency in effect has not been reviewed call by call. These calls are: settings pushes,
  erasure, moves, backups, hub registration, share notices, outbound events.

## Consequences

- A stalled Account answers JMAP reads within 25 s and writes within 40 s, instead of when the platform gives up
  (minutes) or the client does. Other Accounts' results in the same request are kept.
- An unknown JMAP write leaves the client to resynchronise. A client that repeats an EmailSubmission/set create
  blindly sends the message twice. RFC 8620 has no error that means "unknown"; `serverPartialFail` would fit, but
  the RFC strongly discourages it.
- A client whose request timeout is under 40 s gives up on a stalled write before its answer comes. The conformance
  harness's request timeout is raised from 10 s to 30 s for that reason. Bulwark's 30 s still misses a 40 s answer.
- A healthy write over 40 s, such as a very slow import of a large message, is reported as unknown though it
  commits. None has been seen.
- During a stall, every request to the Account still costs up to 25 s, lost or not: the mark spares attempts, not
  time.

## Deferred: the accept handshake

The other option was that every call carry a callback the object calls when the method starts. A write would wait
for the caller's yes before it leaves the queue. A call not accepted within 6 s would then be definitely not run,
safe to report as unavailable and to retry, writes included. The observed failure (an object that never runs the
method) would get a fast, definite answer instead of an unknown one after 40 s.

It is deferred until the deadlines show whether it is needed.

- It costs one extra message per call and a round trip on writes that reach an idle queue.
- It adds code to the Account's queue.
- It depends on platform behaviour no document describes: whether a callback reaches a caller whose context has
  ended, and what a Durable Object does with an RPC whose caller left. These need a platform probe first.

Deploying it later has a skew to handle. During a deploy an old Account object can receive a call from a new edge,
and a JavaScript method ignores a trailing argument it does not declare. An old object would run the write without
ever calling `accept`, and the edge would then report a write that ran as "not run". So the handshake needs a new
method name, or a contract version the object checks, as the IMAP and SMTP contracts do (`IMAP_CONTRACT`,
`SMTP_CONTRACT`). A trailing argument on the existing methods is not enough.
