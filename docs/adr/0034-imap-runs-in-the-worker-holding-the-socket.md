# IMAP runs in the Worker holding the socket, one Account call per command

Status: Partly superseded by ADR 0058 (decided 2026-10-25)

An IMAP connection is a raw TCP socket that stays open for hours. It lives in the stateless Worker invocation that
receives it (the `connect()` handler). That invocation keeps all per-connection state in memory. It calls the Account's
Durable Object once per command, or once per page of a large command, over one `imap(ctx, op)` RPC.

We chose this over a Durable Object per session because a raw socket cannot hibernate:

- an object holding one bills 128 MB of duration for the connection's whole life;
- the platform only promises to keep it alive for 15 minutes per socket.

A Worker invocation bills CPU only. Decided with the owner on 2026-10-25.

## Decision

- **Where things run.** The `connect()` handler on the main Worker parses, serializes, pipes bodies and backfills
  structure for old mail. It sits beside `fetch`, so the RPC contract and the object's code normally deploy together.
  Every store read and write runs in the Account object, on its CPU budget, inside its operation queue.
- **Session state in the isolate**:
  - the verified caller;
  - enabled extensions;
  - the namespace map from rendered names to `(accountId, mailboxId)`;
  - the selected Mailbox with its Epoch and UIDVALIDITY;
  - the MSN map (sorted UIDs, as runs or a `Uint32Array`, built at SELECT from the `(mailboxId, uid)` index);
  - `knownModseq`;
  - pending vanished UIDs and flag updates;
  - SEARCHRES's saved set;
  - the input queue.
- **One RPC with a discriminated `ImapOp`** (`packages/worker/src/imap/ops.ts`). Every op carries a `contract` number;
  the object answers `{stale: true}` to any other, and the session sends `* BYE [UNAVAILABLE]`. Every result carries
  the Account's Epoch and the selected Mailbox's UIDVALIDITY. A change (a Restore) ends the session the same way
  before anything else is written.
- **Reads are hedged, writes are sent once.** Pure reads use the `unbounded` policy with a shared `callId`. Writes go
  out a single time with no `callId`, so they are never joined or replayed. A write that fails without a definite
  answer ends the session with `* BYE [UNAVAILABLE]` rather than a guessed tagged reply. The client reconnects and
  resyncs with QRESYNC.
- **Bodies stream from R2 at the edge.** The object checks visibility and returns the blob hash, size and part
  offsets. The Worker reads R2 through the `MAIL` binding and pipes it, as the download route does
  ([ADR 0013](0013-durable-object-placement.md)). The object never relays message bytes.
- **Commands run strictly in order.** Parsing reads ahead within a 256 KiB input queue, so a pipelined batch costs no
  read stalls. Each command's responses are written, awaiting the writer's backpressure, before the next starts. Large
  results are paged (2,000 messages or 4 MiB of metadata per call). A page boundary is not a sync point, so the MSN
  map moves only where RFC 9051 §7.5.1 allows.
- **IDLE and unsolicited updates come from the User's Push hub** ([ADR 0008](0008-per-user-push-hub.md)) over one
  hibernatable WebSocket per connection, with its own connection cap. A wakeup costs at most one O(changes) delta
  read, and none when the change names no Mailbox the session has selected.
- **Transport behind a small adapter.** Three sources feed the same `connect()`:
  - Spectrum's Worker target in production;
  - a service binding (GA, used by tests);
  - a WebSocket bridge for the dev harness and a VPS relay.

  TLS terminates before the Worker; the Workers runtime has no server-side TLS. The VPS relay serves public clients
  instead of Spectrum ([ADR 0058](0058-public-imap-and-smtp-reach-the-worker-through-a-tls-relay.md)).
- **Wire format is the pure `packages/imap`**: the incremental parser with the input caps, the serializer under the
  literal rule, modified UTF-7, sequence sets and the flag table. IMAP policy (rights, `\Deleted`, EXPUNGE, APPEND,
  uid-addressed writes, SEARCH) goes to `packages/store`, so a JMAP call and an IMAP command meet the same rules.

## Why not the alternatives

- **A Durable Object per session, handed the socket**:
  - about 324,000 GB-s, some $4, per always-on connection per 30 days past the free allowance;
  - idle connections cut after the 15-minute pin;
  - one more hop when the session object is not beside the Account's.
- **A per-User session object holding all of a User's sockets**: the same duration bill per User with any connection
  open and the same 15-minute pin. The coordination it would give is the Push hub's job already.
- **Sockets in the Account object**: the object never hibernates, and one slow client delays every JMAP call through
  its queue.
- **Polling for changes instead of the hub**: at 30 s, about 86,000 object requests per connection per month and up to
  30 s of latency. Kept only as the fallback while the hub socket is down.
- **TLS in the Worker** (a WASM TLS stack behind a passthrough listener): the Worker would hold the private key, renew
  certificates and spend its per-invocation CPU on every handshake. Revisited only if the platform offers passthrough
  where termination is unavailable.

## Consequences

- An invocation's limits bound a session: 5 minutes of CPU and the subrequest cap (R2 calls, RPCs and hub messages
  count). The Worker sets `limits.subrequests` explicitly. A session meter counts commands, bytes and subrequests.
  Past a pinned threshold or 90% of the cap, the meter ends the session at a command boundary with
  `* BYE [UNAVAILABLE] Session renewal`. Both settings are Worker-wide.
- An isolate's 128 MB is shared by every connection it runs. A worst-case session holds about 1 MB (a fragmented MSN
  map of 100k messages, the input queue, one command's literals, buffered output). The map is run-encoded so most are
  a few KB, and a SELECT can be refused with `NO [LIMIT]` past a per-isolate budget.

  A session under COMPRESS=DEFLATE (docs/imap-conformance.md X6) adds:
  - about 102 KiB of native zlib memory for its deflate (level 1, windowBits 13, memLevel 7);
  - 40 KiB for its inflate (windowBits 15, the client's choice);
  - up to 64 KiB of inflated input held ahead of the parser (measured 2026-12-01).

  So its worst case is about 1.2 MB, outside the map budget. Level 1 costs about 7 ms of CPU per MB sent.
- Every deploy ends every session within 20 minutes. During those minutes old session code talks to new object code,
  which the contract number catches. Clients with QRESYNC resync with one SELECT and a delta; others refetch the
  folder's flags.
- The parser must stay linear and bounded on hostile input before authentication:
  - a 64 KiB command line;
  - 1 KiB per literal and 2 KiB per command before login;
  - 64 KiB per literal and 256 KiB per command after;
  - nesting depth 16;
  - `* BYE [TOOBIG]` for an over-cap non-synchronizing literal rather than reading it.

  APPEND's message streams to R2 and is never buffered.

## The session as built

- **A preamble on the service-binding path.** A binding forwards a socket with no client address and no word on TLS
  (`socket.opened` gives only the address the caller dialled, workerd, 2026-10-25). Its caller, the bridge or a test,
  sends one line first, `CUBBY-IMAP <IMAP_PREAMBLE_SECRET> {secure, remoteAddress, source}`. A connection without it
  is closed unanswered.

  The secret is the preamble's own, not the internal marker. So it can be rotated alone, and a leak of it grants no
  Durable Object call. It is compared in constant time (SHA-256 of both, then `timingSafeEqual`), as is the bridge's
  bearer `IMAP_BRIDGE_SECRET`.

  An address that is not an IPv4 or IPv6 literal counts as none, so it cannot share a rate-limit key with other
  connections. A Spectrum-fed connection (IM13) cannot assert TLS or an address for itself. Rejected: a static `props`
  on the binding, which cannot vary per connection.
- **No `fetchBody` op.** `fetchMeta` already answers each message's blob hash, size and structure only for messages
  the viewer may see. That answer is what the Worker needs to read sections from R2. `fetchMeta`'s pages with
  structures or header blocks stop at 4 MiB, since a session holds one in an isolate its connections share.
- **A flat map with an isolate budget.** The MSN map is the `Uint32Array` `mailboxUids` returns. The maps of an
  isolate's sessions share 32 MiB. Past that, SELECT is `NO [LIMIT]` and a sync that would grow the map ends the
  session. Run encoding waits for the beta's measure of how many connections share an isolate.
- **The meter counts subrequests only**:
  - every attempt the Account's stub sends (hedges, retries and generation redirects counted by the call wrapper's
    attempt hook);
  - every R2 read;
  - the per-command credential and setting checks, counted high since a cached check makes none.

  `limits.subrequests` is 1,000,000. Past 90% the session renews at a command boundary, and past 98% mid-command. A
  call the runtime refuses for the cap renews the session too. A CPU threshold waits for the beta's measured CPU per
  unit of work.
- **Rate limits count failures only, after verifying.** With a client IP, a failure counts under `(ip, username)` in
  `AUTH_LIMIT` and under the IP in `IMAP_IP_LIMIT` (100 a minute). Without a client IP, it counts under the username.

  Over a limit, a failure is answered `NO [UNAVAILABLE]` after 2 s, and a correct password always passes. So neither
  many Users behind one address (CGNAT, a provider's mail fetchers) nor someone hammering an address locks a User
  out. Rejected: refusing a key over its limit before verifying, which let 101 failures from one address lock out
  every User behind it.
- **Once the client has seen part of an answer, a failed read ends the session.** A sync point writes its EXPUNGE or
  VANISHED and EXISTS, and moves the map. Only then does it read the changed flags. SELECT's QRESYNC answer may span
  pages. In both cases a tagged NO then would leave the client's view and the map apart, so both flush and end with
  `BYE [UNAVAILABLE]` on a failure. A read that fails before anything is written fails only its command.

## The writes as built

- **Seven write ops, each sent once.** `store`, `seen`, `expunge`, `copyMove`, `append`, `mailboxSet` and
  `subscribe` join `putStructure` under the `once` policy (contract 2).

  Except for `seen` and `putStructure`, a write that fails without an answer ends the session with
  `BYE [UNAVAILABLE]`. Those two, which the next FETCH does again, are only logged. A write the
  Account refused with a status before any work (disabled, moving) is `NO [UNAVAILABLE]`.

  A refusal comes back as a value (`refused`), which the session answers as its NO:
  - `[NOPERM]` for the letters;
  - `[TRYCREATE]` for a missing target and `[NONEXISTENT]` for a missing source;
  - `[TOOBIG]`;
  - `[OVERQUOTA]`;
  - `[UNAVAILABLE]` for a retryable one;
  - a plain `[CANNOT]` where the store's policy refuses whatever the letters: a role Mailbox renamed or destroyed, or
    a protected share notice moved.

  A STORE hit by both the Keyword cap and UNCHANGEDSINCE sends the LIMIT as an untagged NO before its tagged
  `OK [MODIFIED ...]`.
- **Letters.** The Account passes the Role's letters for a Grant holder and every letter for a sharee, which the store
  cuts to their share's (ADR 0035). CREATE needs `k` and RENAME and DELETE `x`, checked by the Account before the
  Mailbox/set store paths, which no share reaches.
- **The map moves for the session's own removals.** EXPUNGE, UID EXPUNGE and MOVE report what the store removed at
  once, as EXPUNGE or VANISHED. They also take what it removed out of the map. The next delta's Tombstones fall
  outside the map.

  STORE remembers each MODSEQ whose FLAGS it sent until the next sync point. There the delta's entry with that MODSEQ
  is dropped, so a client never hears its own STORE twice. A `.SILENT` STORE sent no FLAGS and remembers none, since
  its messages may hold another session's change, unless no other change came between (below).

  An APPEND to the selected Mailbox ends with a sync point, its EXISTS before the tagged OK (RFC 9051 §6.3.12). COPY
  is not one, so COPY by MSN never moves the map.
- **A non-PEEK body FETCH writes `\Seen` on each page before reading it**, so a page never read stays unseen. It
  answers with FLAGS whether or not they changed: the store's answer does not say which messages it changed, and an
  extra FLAGS is always valid. Never in EXAMINE.
- **APPEND streams its literal into an Upload** at the edge (a `FixedLengthStream` put, as the upload route does).
  Then one `append` op records it under the soft limit, prepares it under the import lease outside the queue and
  commits it in the queue.

  Once prepared, the Upload's object is deleted and the commit drops its row and counted bytes, so the message is
  never counted twice. If the delete fails, the hourly expiry job ends both. A recording refused (over quota, a full
  store) deletes the object. A lease waited out, a preparation that threw or a commit the queue refused ends the
  Upload the same way.

  An R2 fault mid-literal reads the rest and answers `NO [UNAVAILABLE]`. A literal not followed by its line end, or a
  closed connection, deletes the Upload. No quota check runs before the `+`: it would cost every APPEND a second call
  into the Account.
- **Every write goes a page of 2,000 UIDs per op**, as FETCH does, so no call into the Account does more than a
  page's work:
  - STORE;
  - the seen writes;
  - COPY (its COPYUID gathered over the pages);
  - MOVE (each page's untagged `OK [COPYUID]` and expunges).

  EXPUNGE and CLOSE first read the Mailbox's `\Deleted` UIDs with a SEARCH DELETED, then expunge them in pages.
  CREATE and RENAME make missing levels above the new name as plain Mailboxes, and destroy them again if the write is
  refused. RENAME under itself is refused first. `RENAME INBOX` is `NO [CANNOT]`.
- **The session flows' pins** (perf-budgets, 2026-10-25) are on a 10k Inbox of one Email per Thread, the realistic
  case. The store-level IMAP write flows seed one Thread of 10k Emails, add blob rows and plant no structures.

  UID EXPUNGE of 500 is 8,580 statements in the session flow (8,589 once EXPUNGE became a sync point) and 6,547 at the
  store level. The counts differ because:
  - the session's Emails 501 to 1,000 also carry a planted IMAP structure in `bodyStructureJson`;
  - the session flow has no blob rows;
  - each destroyed Email has its own Thread to remove.

  The pin commit's message gave the Thread shapes the other way round.

## IDLE and the hub watch as built

- **One watch per session, opened at login** in the background: `GET /imap/watch` on the User's Push hub, with the
  caller's Roles as a JMAP push connection forwards them.

  The hub accepts the watch hibernatable, tagged `imap`, with no per-session tag: nothing looks a session up. Opening
  the watch runs the hub's registration as a JMAP socket does, so a User without JMAP push hears their Accounts. The
  watch opens from the Worker's own invocation, so it reconciles inline. The Directory-loop rule of reconciling from
  the alarm does not apply to it.

  Each opening registers every Account again, even one the hub's meta lists: an Account drops a subscriber after
  three failed posts without telling the hub. A dropped watch is closed, opens again after a jittered 1, 5, 30, then
  60 s, and marks the selected Mailbox for a delta. So does every opening, the first included, since a SELECT may
  have read a state older than the registration. A renewal hit while opening one ends the session.
- **Its own cap.** Watchers count against `imap.maxConnections` (24), JMAP sockets and streams against
  `push.maxConnections` (16), so neither evicts the other. The oldest watcher past the cap is closed with
  `1008 Connection limit`, and its session ends with `* BYE [LIMIT]` at its next wait.
- **What a watcher hears**: `{accountId, changed, mailboxIds?}` for each Account post in which Email or Mailbox moved,
  sent as the post arrives. It is sent apart from the JMAP delivery round and its credential checks, so a failed or
  hung check never holds an IMAP wakeup. It is one text for every watcher, no statement per watcher.

  The Account names in `mailboxIds` the Mailboxes whose HIGHESTMODSEQ its operations set (from the store's in-memory
  record, no read). It names at most 64, else none, meaning any.

  It names none to a hub sent a User's own state, as one User's `$seen` stamps no Mailbox. Nor does it name any to a
  hub with failed posts behind it, whose lost post may have named a Mailbox this one does not. A registration's
  catch-up names none either.

  A session whose selected Mailbox is not named skips its delta; a moved Mailbox state drops its namespace map.
- **IDLE** answers `+ idling`, runs NOOP's delta at once whenever a change names its Mailbox, and ends with `OK` on
  DONE. A change reported while a delta runs gets another at once. While idle it:
  - checks the credential and `imap.enabled` every 60 s;
  - writes `* OK Still here` every 120 s with a ping the hub's auto-response answers;
  - runs a delta every 60 s while the watch is down;
  - ends with `* BYE` after 30 minutes without a client byte.

  A delta that fails in IDLE ends the session with `BYE [UNAVAILABLE]`, as one failing mid-sync does. That is
  because the parser expects DONE, so a tagged NO would leave the client and parser apart.
- **Outside IDLE** a change only marks the Mailbox: NOOP and CHECK still run their delta every time, so a missed
  wakeup never hides a change from a client that polls. Watchers are left out of the hub's own credential checks;
  each session checks its own.

  A session's own STORE or EXPUNGE wakes it too, and its delta finds only what the session already reported. That is
  because telling that change from another's would need the Account's state in every write's answer. Carrying that
  state costs more than the two-statement delta it saves.
- **Pins** (perf-budgets, 2026-10-25): an IDLE wakeup after one delivery is NOOP's delta, 1 call and 11 statements;
  one for another Mailbox is no call. The hub's round to 1 watcher and to 24 costs the same statements.

## IMAP4rev2 behind ENABLE (2026-10-25)

The owner chose to build IMAP4rev2 before going live. CAPABILITY names IMAP4rev1 and IMAP4rev2 together (RFC 9051
Appendix A), and a session is IMAP4rev1 until the client sends `ENABLE IMAP4rev2`.

- **One session, two revisions.** The ENABLE sets a session flag and the writer's `utf8`. Every rev2 form hangs off
  that flag:
  - SELECT's LIST in place of RECENT;
  - `[CLOSED]` on a second SELECT;
  - ESEARCH for every SEARCH;
  - SAVE and `$`;
  - UTF-8 names;
  - STATUS DELETED and BINARY.

  An IMAP4rev1 session never reaches them, so the target clients, all IMAP4rev1 with extensions, see nothing new.
  Rejected:
  - IMAP4rev2 only (RFC 9051 lets a server drop IMAP4rev1, but Apple Mail, Thunderbird and mutt speak IMAP4rev1);
  - a second session class, which would fork every handler.
- **Names are rendered per revision.** The namespace map renders modified UTF-7 or UTF-8 by the flag, and the ENABLE
  drops the map. So a name is always resolved through the rendering the client was shown (N2's rule). UTF-8
  renderings show control characters as U+FFFD.
- **BINARY streams.** `binarySection` places the part and names the encoding. The Worker pipes the R2 range through
  `partDecoder` and skips the partial's offset in decoded bytes, so a 25 MB attachment is never held whole.

  BINARY.SIZE is `BodyPart.size`, which delivery counted as the bytes `partDecoder` yields (the mime tests hold the
  two equal), so no R2 read answers it. The literal's header goes out before the bytes, so every BINARY value is a
  literal8, and line ends stay as decoded (docs/imap-conformance.md F8).
- **STATUS DELETED** is one `GROUP BY` over the `memberships_deleted` partial index, run only when DELETED is asked;
  the `status` op says so, which raised `IMAP_CONTRACT` to 3.
- **SEARCHRES** keeps the saved UIDs in the selected state, ascending, reset by SELECT. `$` is intersected with the
  map like any UID set, so an expunged message drops out with no bookkeeping. SEARCHRES is not advertised, so an
  IMAP4rev1 session's `$` names nothing, as before.
- **Two fixes came with it, for both revisions.** EXPUNGE and UID EXPUNGE are sync points. After the session's own
  removals they run NOOP's delta, so another session's expunges come before the tagged OK.

  So that the delta does not read back what the session itself just wrote, STORE and EXPUNGE answer `from`
  (contract 4). That is the viewer's HIGHESTMODSEQ in the Mailbox before the write (one more state read per page):
  - when `from` is the session's `knownModseq`, nothing came between, and `knownModseq` moves to the write's own, so
    the delta reads only what came after;
  - otherwise `knownModseq` stays and the delta reads it all.

  A `.SILENT` STORE's own changes are then not reported at the next sync point. UID EXPUNGE of 500 is 2 calls and
  11,060 rows read (1 call and 11,039 before EXPUNGE became a sync point; 17,058 with the full delta).

  Under QRESYNC every FETCH answer carries UID (RFC 7162 §3.2.4 asks it of STORE's and the implicit `\Seen`'s;
  ImapTest of all of them).

## Platform facts

Cloudflare documentation, read 2026-10-25:

- A `connect()` handler only receives connections forwarded from another Worker over a service binding; direct
  public inbound TCP is not supported. Spectrum's application type that routes TCP to a Worker is in private beta.
  Spectrum TCP applications and its TLS termination are Enterprise features today. Whether the Worker target inherits
  that is unknown until the beta.
- Sockets' `secureTransport` and `startTls()` are client-side only. An open socket keeps a Durable Object in memory
  for up to 15 minutes per connection.
- Workers Standard bills no duration; CPU is capped per invocation at 5 minutes by `limits.cpu_ms`; subrequests
  default to 10,000 per invocation and rise to 10 million through `limits.subrequests`. A runtime update gives open
  requests and connections up to 20 minutes.
- Durable Object duration bills 128 MB of wall-clock time while active unless the object hibernates, which only the
  WebSocket Hibernation API allows.
