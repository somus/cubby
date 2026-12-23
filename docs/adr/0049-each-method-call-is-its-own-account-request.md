# Each JMAP method call is a request of its own into the Account

Status: Accepted (decided 2026-10-29)

Decided 2026-10-29, from item 5 of the CPU audit of 2026-10-27.

## Context

About 1 s of JavaScript CPU in one incoming request to a Durable Object replaces its isolate. Yielding within the
request does not help, and separate incoming requests do not add up (ADR 0043). The target is at most about 330 ms
per client-triggerable request into the Account.

The edge sent a JMAP Request whose calls all named one Account to that Account as one `jmap()` call. In a Request
that spanned several Accounts, it sent consecutive calls on one Account as one batch. The Account ran all of them in
one incoming request. Up to 16 calls (`maxCallsInRequest`) added up: 16 Email/query of 65 to 132 ms each are 1 to
2 s, 16 Email/queryChanges about 2.5 s.

The budgets that keep a method within the target (searches, ADR 0043; destroys, ADR 0046; parses, ADR 0047) were made
per run of the dispatcher. So they bounded one request's searches, destroys and parses, each at about 330 ms. They
did not bound the sum of the three, nor the calls with no budget at all.

## Decision

- **One call, one Account request.** The edge resolves every call's result references itself, authorizes it and sends
  it alone to its Account. It does so for HTTP and for JMAP over WebSocket alike (both run `runJmap`). The
  single-Account path and the edge's batches are gone. An implicit call (EmailSubmission/set's Email/set, a copy's
  destroy of the originals) still runs within the call that makes it.
- **What crosses calls.**
  - The edge already resolved references between batches. It now does so for every call, against every earlier
    response, with the same `resolveReferences` the Account used. So `resultOf` still names the first response of a
    call (RFC 8620 §3.7), never its implicit one.
  - Each call takes the creation ids made so far and brings back the ones it adds; the Request's `createdIds` is
    echoed when it was sent.
  - Only a call that may write, or names a creation id (`#id`), is sent the map, and the Account answers only the ids
    the call added. So a large map does not cross with every call.
  - `sessionState` is the edge's, as before.
  - Each call gets what the earlier responses left of the response budget.
- **Budgets per call.** The dispatcher still makes one search, destroy and parse budget per run, and a run is now one
  client call, so each call has its own. A call's CPU is bounded by its own budgets; what one Request may do in all is
  16 times that, spread over 16 Account requests.
- **States across calls.** Each call's answer carries where the Account's Changes stood as it started and ended.
  - Once anything wrote between two calls of the Request on an Account, every later /get there answers `state` at
    most where the call before that write ended (docs/jmap-conformance.md C5). So a client that keeps an Email/get
    state after its Email/query still gets the Email delivered between them from /changes.
  - A state is `<epoch>.<changeId>` (ADR 0007), and any change id up to the counter is a valid position for every
    type. So the older state only has /changes answer again what the client already has.
  - /changes, /set and /query states are left as they are.
- **Failures per call.** ADR 0042's policies apply to each call: a read is hedged and retried, a write sent once and
  reported "outcome unknown" past its deadline.
  - An Account that did not answer, or refused with 410, is not called again in the Request, as before.
  - A refusal with another status (503 while the Account moves, 409 on hold, 507 when full) is still the Request's
    HTTP status when nothing ran before it.
  - After a call has run on an Account or the Push hub, such a refusal answers the refused call `serverUnavailable`
    (`overQuota` for 507), since the Account refused before any work. The Account's later calls are still sent. A
    request-level problem the Account raises then answers the call `serverFail`. Either way a client's retry does not
    repeat the writes that ran.
  - The deadlines are per call, with none for the whole Request. A Request of 16 calls into a stalled Account can
    wait 16 deadlines, as one with 16 copies already could.
- **No batch of cheap calls.** Sending provably cheap calls together (Mailbox/get, Identity/get, gets by a few ids)
  would save round trips. But "cheap" would need a CPU bound per method and its arguments (a sharee's Mailbox/get
  computes their own counts; a get of 500 ids is not small). The edge would also have to keep the references inside a
  batch for the Account to resolve. Measured, the extra calls cost about 1 ms each in local workerd; a split is kept
  until a client's latency shows otherwise.

## Consequences

- Every Account request carries at most one client call. The perf flows count it:
  - The first sync through the edge (Mailbox/get, Email/query, Email/get) makes 3 Account calls where it made 1.
  - Bulwark's label counts make 14 Account calls where they made 1.
  - Each call repeats the Account's per-request work, its operation snapshot and post-operation check, about 7
    statements: 16 to 30 and 41 to 132 statements in those flows.
- Latency, in local workerd at 250k Emails:
  - the first sync took 4 ms (median of 7) where it took 3;
  - the label counts took 132 ms where they took 112;
  - 16 Mailbox/get of no ids took 15 ms where they took 2.
- On Cloudflare each extra call also costs a round trip from the edge to the Account. It is small when the Account is
  placed near its User (ADR 0013), more across regions; not measured on Cloudflare.
- A Request may now search, destroy and parse up to 16 times what one call may, each call in its own request. That
  is 16 x 500 Emails destroyed and 16 x 34 MiB of parse bytes. Calls of one Request no longer compete for a budget.
- Calls of one Request are no longer run back to back in the Account: a delivery or another client's call can run
  between them, as it already could between Requests. RFC 8620 promises order, which holds, not isolation.
- A write posts its state change, and reports its usage to the Directory (`updateUsage`), after its own call. So a
  Request with two writes may push two StateChanges and make two usage reports where it made one.
- Each call reads the change mark as it starts and ends, two statements more. A /get may answer an older state after
  another write came between the Request's calls (C5), and a /set with `ifInState` from it then answers
  `stateMismatch`.
- Each call is a subrequest of the Worker, a hedged read two: a Request makes up to 32 into its Accounts, where it
  made as few as one or two.
- The Account's own multi-call run, EmailPush's Email/get of each query's matches, is one request still. Its filters
  share one search budget (ADR 0043), and its gets read only the delivered Emails.
