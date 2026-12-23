# Account objects are placed by their first use and moved by copy, never pre-created

Status: Accepted

A Durable Object is created near the colo of its first call and never moves afterwards, and a location hint counts only on that first call, whoever makes it.

Which colo a user enters at is chosen by their ISP, not by Cloudflare or the Operator. On 2026-10-15 a home broadband line of a large Indian ISP entered at Marseille for Free-plan addresses (the staging Worker's included) while paid-plan addresses stayed in India. No colo in India hosts Durable Objects.

So an Account's object is created by its owner's first use, wherever that enters ("follow the user"), never by the Directory or an admin call. A badly placed object is fixed by copying it to a new object created with the right hint.

## Decision

- The Directory takes `DIRECTORY_LOCATION_HINT`, which every caller passes on every stub, since any call may be the first. Changing it later moves nothing.
- An Account has no hint by default. `account create --location` or the `placement.defaultLocationHint` setting records one on the Account row. Otherwise the first call that carries an entry colo (`PlacementVia` in `packages/worker/src/contracts.ts`) creates the object near that colo and records where it came from (`placedAt`, `placedColo`, `placedVia`). Creating a User, Grants, settings pushes, the post-deploy sweep and erasure never call an unused Account. The exception is an Import start, which the Directory makes. The Directory first records the region of the Operator's entry colo (`regionOfColo`) as the hint, since the Operator is usually near the migrating user.
- A Push hub takes no hint: no `PUSH_HUB.get` passes one, so it is created where its first caller runs.
- `account move <id> --region` copies the Account into `<id>-g<n+1>`, created with the region's hint, then repoints it. Exactly one object serves the Account at any moment:
  - Before the commit, the target is named nowhere and refuses every call but the move's own.
  - After it, the former object refers every call one generation on (`accountMoved:<generation>`) and is wiped after 24 hours. A caller with a stale generation follows one referral per move since.
- The environment's R2 bucket is created in the Directory's R2 location (`setup infra --location`); a bucket's location is fixed when its name is first created.
- An RPC has no time limit of its own. So every idempotent Worker-to-object call is hedged on a fresh stub after 2 s, unless its object was found slow or lost in the last 30 s (`packages/worker/src/http/rpc-call.ts`). One that nothing in the object queues is bounded at 6 s; a read that waits on an Account's operation queue at 25 s. A write for a client is sent once and given up after 40 s, a delivery after 15 s ([ADR 0042](0042-calls-into-an-account-have-deadlines.md)).

## Consequences

- `cubby doctor` warns when an Account runs in a region other than where most of its requests enter, and names the move. Accounts placed before the first-use record count as `unrecorded`.
- A Shared Account used from several regions sits where its first user entered; the others pay a cross-region hop per request.
- Every JMAP request goes through the Account's object; only Blob downloads and Share links stream from R2 at the edge after a Directory check. There are no read replicas or edge caches, so a distant User pays the hop on every request.
- An Account whose object was created near the Directory (an unknown entry colo, a delivery before any sign-in from the region) stays there until moved.

## Platform facts

Cloudflare documentation, read 2026-10-15:

- Objects never change location after creation; dynamic relocation has been "planned for the future" since at least 2020. Objects move between machines, not locations.
- "Only the first call to `get()` for a particular Object will respect the hint." Hints are best effort. `sam`, `afr` and `me` spawn no objects and fall back to a nearby region; `apac-ne` and `apac-se` exist since 2026-06-19.
- 31 colos host Durable Objects, none in India (where.durableobjects.live, a community map, data of 2026-10-15):

  ```text
  AMS ARN ATL BNE CDG DEN DFW EWR FRA HKG IAD ICN KIX LAX LHR LIS MAD MEL MIA MRS MXP NRT ORD OTP PRG SEA SIN SJC SYD VIE WAW
  ```

  An object created from an Indian colo lands in SIN (from DEL, in HKG or SIN); one created from MRS lands in CDG, MXP or MRS.
- The ISP decides the entry colo; it "cannot be configured per zone, per account, or by support request".
- A DO RPC has no wall-clock limit while the caller stays connected. A lost connection surfaces as `Error: Network connection lost.` with `.retryable`; `.overloaded` errors must not be retried; a stub that threw must be replaced. Soft limit about 1,000 requests per second per object.
- Smart Placement and Worker placement hints affect only `fetch` handlers, not RPC to Durable Objects.

Measured:

- Entry colos from India (Globalping probes and one home broadband line, 2026-10-15):
  - One large broadband ISP's Free-pool traffic entered at MRS at 100 to 190 ms.
  - A large mobile ISP's Free-pool traffic entered mostly at SIN at 40 to 95 ms.
  - Four other ISPs' Free-pool traffic stayed in India.
  - Paid-pool addresses and `1.1.1.1` entered in India at 4 to 62 ms.

  The split follows Cloudflare's IP prefix, and `*.workers.dev` and Workers Custom Domains on Free zones behave like Free sites.
- RPC from the MRS edge to objects in NRT (staging, 2026-10-15): about 250 ms median, p99 1.4 to 1.8 s. During an incident calls hung 13 to 25 s before `Network connection lost.`, with the object spending milliseconds on each.
- Moving staging's Operator Account from KIX to weur (2026-10-16): `Mailbox/get` time to first byte from that broadband line fell from 387 ms to 201 to 217 ms median.
- An object in another region than its R2 bucket pays 2 to 4 times on every R2 flow (2026-10-19). A streamed put ran at about 8 MB/s from CDG to an APAC bucket, and at 22 to 37 MB/s from SIN beside it.
- A move copies 250,000 Emails (a 994 MB store, 746,054 rows) in 49 s in one local workerd (2026-10-16). Between regions each 5,000-row page adds a round trip, about a minute more from Marseille to Tokyo.
